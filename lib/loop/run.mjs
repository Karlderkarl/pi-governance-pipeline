// run.mjs — the governance-driven pipeline loop.
//
// Per issue: research (cached) → implement → integrity check → deterministic
// gates → review diff → three independent reviewers → gate → master review
// → approve | reject | take_over | split. Counters and budget
// live in .pipeline/state; the master cannot approve over a blocking gate;
// an abort writes MEMORY.md and names the issue. Every model call is a
// separate process of the harness chosen for its provider.
//
// Messages on stderr are stable: operators grep them, and so does the parity
// suite that pins every rule this loop encodes.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { effectiveGates, effectiveIssueSource, modelIdentity, readConfig, resolveAllModels, validate } from "../contract/index.mjs";
import { quoteDecisionMarkers } from "../contract/parse.mjs";
import { captureDiff, readDiffPaths } from "../diff/capture.mjs";
import { ADAPTERS, harnessesInUse, invokeRole, parseHarnessSpec, routingErrors } from "../harness/adapter.mjs";
import { GUARD_OFF_WARNING, guardDisabled } from "../guard/patterns.mjs";
import { preservePaths } from "../integrity/governance-paths.mjs";
import { controlPaths, guardControl } from "../integrity/control.mjs";
import { scanDecisionMarkers } from "../integrity/markers.mjs";
import { compareSnapshots, describeDiff, restoreSnapshot, takeSnapshot, uncoveredLinks } from "../integrity/snapshot.mjs";
import { openIssueSource } from "../issues/source.mjs";
import { createLogger } from "../log/events.mjs";
import { checkModelIds } from "../models/model-ids.mjs";
import { prunePrompts } from "../log/prune.mjs";
import {
	REVIEW_REMINDER,
	buildImplementPrompt,
	buildMasterPrompt,
	buildResearchPrompt,
	buildReviewPrompt,
} from "../prompts/build.mjs";
import { findingsToProse, followupsToProse } from "../review/findings-prose.mjs";
import { allDroppedGate, gateTextForPrompt, runGate } from "../review/gate.mjs";
import { parseMasterDecision } from "../review/master-decision.mjs";
import { KNOWN_SEVERITY, UNPROCESSED_SEVERITY, checkReviewerText, extractJson, severityOf } from "../review/reviewer-output.mjs";
import { attemptsOf, budgetOf, escalate, initState, loadState, readAllStates, recordAttempt, registerSplit, setContributors, setIssueStatus, setReviewPause, setUsagePause } from "../state/store.mjs";
import { acquireRunLock } from "../state/lock.mjs";
import { git, hasGitBinary, hasHead, isGitWorkTree, runShell } from "../util/exec.mjs";
import { attemptTag, capUtf8, excerpt, headTail, intEnv, isoDate, runIdNow, sanitizeIssueId, tailLines } from "../util/text.mjs";
import { blockIssue } from "./blocker.mjs";
import { BudgetStop, callModels, checkBudgets, countsTokens, startClock, stopClock, unknownElsewhere } from "./budget.mjs";
import { commitApproved } from "./commit.mjs";
import { stashRejectedTree } from "./stash.mjs";

export const USAGE = `auto-develop — the governance-driven pipeline (pi-governance-pipeline).

  pipeline run [flags]                run every open issue of the issue source
  --dry-run                           routing and prompts, zero model calls
  --issue <id>                        run a single issue
  --unattended [--yes]                privileged steps allowed (confirmed once, before the loop)
  --auto-merge [--yes]                adaptation point: parsed and confirmed, not implemented;
                                      grants no privileges — that is --unattended
  --max-runs <n>                      optional invocation cap across issues
  --harness <spec>                    pi (default) | claude-code | provider=harness,...
  --yes, -y                           answer every startup gate yes (non-interactive runs)
  --help, -h

Everything else is read from governance (AGENTS.md). LINT_CMD, TEST_CMD and
ISSUE_SOURCE in the environment override the contract for one run.`;

const RANK_TAG = { 0: 2, 2: 1 };
const rankOfCheck = (exit) => RANK_TAG[exit] ?? 0;

class Die extends Error {
	constructor(message, exit = 1) {
		super(message);
		this.exit = exit;
		this.die = true;
	}
}

function ask(question) {
	return new Promise((resolvePromise) => {
		const rl = createInterface({ input: process.stdin, output: process.stderr });
		rl.question(question, (answer) => {
			rl.close();
			resolvePromise(answer);
		});
	});
}

const hasTty = () => Boolean(process.stdin.isTTY);

export async function runPipeline({ root, flags, env = process.env, stdout = process.stdout, stderr = process.stderr, fetchImpl, now = () => performance.now() }) {
	let release;
	try {
		release = acquireRunLock(root);
		return await run({ root: resolve(root), flags, env, stdout, stderr, fetchImpl, now });
	} catch (error) {
		if (error?.die || error?.code === "PIPELINE_CONTROL") {
			stderr.write(`error: ${error.message}\n`);
			return error.exit ?? 1;
		}
		if (error?.code === "CONTRACT") {
			stderr.write(`contract error: ${error.message}\n`);
			return 2;
		}
		throw error;
	} finally { release?.(); }
}

async function run({ root, flags, env, stdout, stderr, fetchImpl, now }) {
	const warn = (m) => stderr.write(`${m}\n`);
	const childEnv = { ...env };
	const ctx = { root, flags, env, childEnv, stdout, stderr, warn, now };
	const number = (name, fallback, options = {}) => intEnv(env, name, fallback, { ...options, warn });

	// ---------------------------------------------------------------- knobs
	ctx.pipelineDir = join(root, ".pipeline");
	ctx.agentsFile = env.AGENTS_FILE ? resolve(root, env.AGENTS_FILE) : join(root, "AGENTS.md");
	ctx.soulFile = env.SOUL_FILE ? resolve(root, env.SOUL_FILE) : join(root, "SOUL.md");
	ctx.memoryFile = env.MEMORY_FILE ? resolve(root, env.MEMORY_FILE) : join(root, "MEMORY.md");
	ctx.commitApproved = (env.COMMIT_APPROVED ?? "1") !== "0";
	ctx.diffMaxBytes = number("DIFF_MAX_BYTES", 524288);
	ctx.binaryReviews = {};
	if (env.BINARY_REVIEW_FILE) {
		try {
			ctx.binaryReviewFile = realpathSync.native(resolve(root, env.BINARY_REVIEW_FILE));
			const rel = relative(realpathSync.native(root), ctx.binaryReviewFile);
			if (!(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) throw new Error("must live outside the working tree");
			const receipt = JSON.parse(readFileSync(ctx.binaryReviewFile, "utf8"));
			if (receipt.version !== 1 || receipt.approved !== true || !receipt.files || typeof receipt.files !== "object" || Array.isArray(receipt.files) || Object.values(receipt.files).some((v) => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))) throw new Error("expected version 1, approved: true and files mapping paths to SHA-256 hashes");
			ctx.binaryReviews = receipt.files;
		} catch (error) { throw new Die(`BINARY_REVIEW_FILE: ${error.message}`); }
	}
	ctx.reviewersMaxBytes = number("REVIEWERS_MAX_BYTES", 65536);
	ctx.exclusionsMaxLines = number("EXCLUSIONS_MAX_LINES", 200);
	ctx.blockerHistoryMax = number("BLOCKER_HISTORY_MAX", 5);
	ctx.blockerHistoryMaxBytes = number("BLOCKER_HISTORY_MAX_BYTES", 16384);
	ctx.promptKeepRuns = number("PROMPT_KEEP_RUNS", 3, { min: 1 });
	ctx.roleTimeoutSeconds = number("ROLE_TIMEOUT_SECONDS", 0);
	// Gates and `!command` sources run project commands; a test run stuck in
	// watch mode must not hold an unattended loop. Falls back to the role cap.
	ctx.gateTimeoutSeconds = number("GATE_TIMEOUT_SECONDS", ctx.roleTimeoutSeconds);
	// Unlike the byte caps above, a bad value here is fatal rather than
	// reset: those are performance knobs, this is the floor of the review panel.
	const minRaw = env.MIN_REVIEWERS ?? "2";
	if (!/^[1-9][0-9]*$/.test(minRaw)) throw new Die(`MIN_REVIEWERS must be an integer >= 1; got '${minRaw}'`);
	ctx.minReviewers = Number(minRaw);
	if (ctx.minReviewers > 3) throw new Die("MIN_REVIEWERS cannot exceed the three configured reviewer roles");
	if (flags.maxRuns !== null && flags.maxRuns !== undefined) {
		if (!/^[1-9][0-9]*$/.test(String(flags.maxRuns))) throw new Die(`--max-runs must be an integer >= 1; got '${flags.maxRuns}'`);
		ctx.maxRuns = Number(flags.maxRuns);
	} else ctx.maxRuns = null;
	try {
		ctx.harnessSpec = parseHarnessSpec(flags.harness ?? "pi");
	} catch (error) {
		throw new Die(error.message);
	}

	// The flag is parsed and confirmed at the safety gate so an adapted
	// pipeline can hook a real merge here. The reference does not merge.
	if (flags.autoMerge) warn("auto-merge: not implemented in the reference script — adapt this step");

	// ---------------------------------------------------------- safety gate
	// pi has no permission dialog and `pi -p` has no UI. This startup gate is
	// the only place a human can intervene, so it runs before the loop. Trust
	// comes from the flag the human confirmed here, never from the environment:
	// a PIPELINE_UNATTENDED=1 exported in a shell to quiet the guard must not
	// turn a plain run into a trusted one.
	if (env.PIPELINE_UNATTENDED === "1" && !flags.unattended) {
		warn("warning: PIPELINE_UNATTENDED=1 in the environment is ignored; child processes are trusted only after --unattended has passed the startup gate");
	}
	delete childEnv.PIPELINE_UNATTENDED;
	// Kept, because switching the guard off is the operator's documented
	// choice — but never silent: a user-level PIPELINE_GUARD=off set for
	// interactive sessions also reaches every implementer this run starts.
	if (guardDisabled(env)) warn(`warning: ${GUARD_OFF_WARNING}`);
	if (flags.unattended || flags.autoMerge) {
		if (!flags.assumeYes) {
			if (!hasTty()) throw new Die("--unattended/--auto-merge on a non-interactive stdin requires --yes");
			const reply = await ask(
				flags.unattended
					? `Run unattended (privileged steps, auto-merge=${flags.autoMerge ? 1 : 0})? [y/N] `
					: "Run with --auto-merge (declares intent for an adapted merge step; grants no privileges)? [y/N] ",
			);
			if (!/^[yY]/.test(reply)) throw new Die("aborted at the safety gate");
		}
	}
	// Trust comes from --unattended alone. --auto-merge used to grant it too,
	// which made a flag named after merging the shortest route to `--approve` /
	// `bypassPermissions` — the one effect its name does not mention, and the
	// opposite of what `run --help` promises for it ("parsed and confirmed, not
	// implemented"). It still passes the startup gate, because an adapted
	// pipeline that hooks a real merge here must stay human-acknowledged.
	if (flags.unattended) {
		// The pipeline-guard extension cannot ask under `pi -p` and would block
		// every privileged step of the child processes. The human confirmed
		// above, once — the two halves of the safety rule meet at this variable.
		childEnv.PIPELINE_UNATTENDED = "1";
	}
	ctx.trusted = Boolean(flags.unattended);

	// ------------------------------------------------------------ binaries
	// Dry-run never launches a model, so the harness can be missing there.
	// A real run without it would burn the tree budget on empty reviewer files.
	ctx.gitOk = isGitWorkTree(root);

	// ------------------------------------------------------------- contract
	const source = readConfig(ctx.agentsFile);
	for (const w of source.warnings) warn(`warning: ${w}`);
	const { errors, warnings } = validate(source.config, source, env);
	for (const w of warnings) warn(`contract warning: ${w}`);
	if (errors.length > 0) {
		for (const e of errors) warn(`contract error: ${e}`);
		return 2;
	}
	ctx.config = source.config;
	// The contract is clean; now the prose. A marker govern left in SOUL.md or
	// a harness copy is an open decision that would enter every prompt as if
	// it were one. A dry-run only notes it: routing and prompts are still worth
	// checking while a decision is pending.
	const markers = scanDecisionMarkers(root, ctx);
	if (markers.length > 0) {
		for (const m of markers) {
			warn(`${flags.dryRun ? "note" : "governance error"}: ${m.file}:${m.line} still carries [${m.marker}]; decide it in /govern before a real run`);
		}
		if (!flags.dryRun) return 2;
	}
	ctx.models = resolveAllModels(ctx.config);
	ctx.blocking = ctx.config.review.blocking_severities.map((s) => String(s).toLowerCase());
	ctx.followup = ctx.config.review.followup_severities.map((s) => String(s).toLowerCase());
	ctx.maxImplement = ctx.config.budgets.max_attempts_implement;
	ctx.maxMaster = ctx.config.budgets.max_attempts_master;
	ctx.maxSplitDepth = ctx.config.budgets.max_split_depth;
	ctx.noSelfReview = ctx.config.models.constraints.no_self_review === true;

	// A harness that runs one provider cannot take another provider's role;
	// refused here, not discovered six attempts later as "empty diff".
	const routing = routingErrors(ctx.models, ctx.harnessSpec);
	if (routing.length > 0) throw new Die(routing.map((e) => `harness: ${e}`).join("\n"));

	// Credential preflight is warn-only and never asks the harness about a
	// model id: passing an AGENTS.md id to `pi auth check --model` treats the
	// first path segment as a native provider, and google/gemini-2.5-flash is
	// an openrouter id there — a healthy run would abort. The binary has to
	// exist; whether its keys work is what the first role call tells us.
	const inUse = harnessesInUse(ctx.models, ctx.harnessSpec);
	for (const name of inUse) {
		const adapter = ADAPTERS[name];
		const found = adapter.resolve(env);
		if (found) continue;
		if (!flags.dryRun) throw new Die(`${adapter.BINARY} is required (every ${name === "pi" ? "role" : "Anthropic role"} runs as ${adapter.BINARY} -p)`);
		warn(`note: ${adapter.BINARY} not on PATH — a real run will fail here`);
	}
	// Reviewers read the working-tree diff. Without a repo the empty-diff
	// check would burn the whole tree budget and then block a correct implementation.
	// The harness check comes first: a missing pi is the more likely mistake.
	if (!hasGitBinary()) throw new Die("git is required (the review diff, the take_over stash and the approve commit all need it)");
	if (!ctx.gitOk) throw new Die("auto-develop requires a git repository");
	// take_over stashes against HEAD and the approve step commits on top of it.
	// `git stash` refuses without an initial commit, silently leaving the
	// rejected tree in place for implement_master — so refuse up front instead.
	if (!hasHead(root)) {
		if (flags.dryRun) warn("note: the repository has no commit yet — a real run refuses to start until there is one (take_over needs a HEAD to stash against)");
		else throw new Die("the repository has no commit yet; create one first (git commit --allow-empty -m init is enough) — take_over needs a HEAD to stash against");
	}
	// pi loads the first hit of AGENTS.override.md, AGENTS.md, … from cwd and
	// ancestors. The harness still routes from AGENTS_FILE. If both exist,
	// every child process follows different instructions than the script.
	if (existsSync(join(root, "AGENTS.override.md"))) {
		warn(`warning: AGENTS.override.md exists — pi loads it instead of AGENTS.md in every child process; routing still reads ${ctx.agentsFile}`);
	}

	// ---------------------------------------------------------------- gates
	const gates = effectiveGates(ctx.config, env);
	ctx.gates = gates.gates;
	ctx.gatesConfigured = ctx.gates.length ? ctx.gates.map((g) => g.name).join(",") : "none";
	if (ctx.gates.length === 0) {
		warn("warning: neither LINT_CMD nor TEST_CMD is set and the contract lists no gates — model review is the only gate for this run");
	}

	if (flags.dryRun) {
		const b = ctx.config.budgets;
		const limits = ["max_attempts_implement", "max_attempts_master", "max_runs_per_tree", "max_split_depth", "max_tokens_per_tree", "max_runtime_minutes"];
		stdout.write(`[dry-run] budgets: ${limits.map((name) => `${name} ${b[name] ?? "not set"}`).join(", ")}\n`);
	}

	// --------------------------------------------------------- issue source
	const sourceSpec = effectiveIssueSource(ctx.config, env);
	// The source command is not a trusted child: it never sees PIPELINE_UNATTENDED,
	// neither an inherited value nor the one the startup gate grants.
	const sourceEnv = { ...childEnv };
	delete sourceEnv.PIPELINE_UNATTENDED;
	ctx.issueSource = openIssueSource(sourceSpec, { root, env: sourceEnv, timeoutMs: ctx.gateTimeoutSeconds * 1000 });
	ctx.issueRel = ctx.issueSource.relPath;
	if (sourceSpec.trust === "external" && !flags.dryRun) {
		// Foreign-authored issue text feeds every prompt of the loop. The
		// prompts frame it as untrusted input; that is a mitigation, not a
		// boundary, so the operator acknowledges it once, before the loop.
		if (!flags.assumeYes) {
			if (!hasTty()) {
				throw new Die(
					`issue source ${ctx.issueSource.describe()} is external (its text is not authored by you); pass --yes to feed it into the loop, and containerize the run`,
				);
			}
			const reply = await ask(`Issue source ${ctx.issueSource.describe()} is external; feed its text into the loop? [y/N] `);
			if (!/^[yY]/.test(reply)) throw new Die("aborted at the safety gate (external issue source)");
		}
	}

	// ----------------------------------------------------------- model ids
	// Last of the preflight, after every local refusal and every confirmation:
	// it is the only one that asks the network. A dry-run stays offline.
	if (!flags.dryRun) {
		const models = (await checkModelIds(ctx.config, { env, fetchImpl })).filter((r) => r.level !== "PASS");
		for (const { level, message } of models) warn(`${level === "FAIL" ? "model error" : "warning"}: ${message}`);
		if (models.some((r) => r.level === "FAIL")) return 2;
	}

	// ------------------------------------------------------------- logging
	ctx.runId = runIdNow();
	ctx.logger = createLogger({ pipelineDir: ctx.pipelineDir, runId: ctx.runId, gates: ctx.gatesConfigured });
	for (const d of ["state", "logs", "prompts", "work"]) mkdirSync(join(ctx.pipelineDir, d), { recursive: true });
	if (git(root, ["check-ignore", "-q", ".pipeline"]).status !== 0) {
		warn("warning: .pipeline/ is not gitignored; it holds diffs and prompts in plaintext and must be ignored");
	}
	prunePrompts(join(ctx.pipelineDir, "prompts"), ctx.promptKeepRuns);

	// Harness paths that are never an implementation: the wrapper and the
	// issue source stay out of the review diff and survive the take_over stash.
	ctx.wrapperRel = env.PIPELINE_WRAPPER ? relativeOrNull(root, resolve(root, env.PIPELINE_WRAPPER)) : "auto-develop.sh";
	ctx.preserve = preservePaths(root, {
		agentsFile: ctx.agentsFile,
		soulFile: ctx.soulFile,
		memoryFile: ctx.memoryFile,
		extra: [join(root, ctx.wrapperRel ?? "auto-develop.sh"), ctx.issueSource.path].filter(Boolean),
	});
	// The integrity snapshot covers the same set: governance, .pi/, the issue
	// source and the wrapper. An implementer that appended issues to tasks.md
	// used to pass unnoticed — the diff filter hid it from the reviewers and
	// the approve step committed it along with the checkbox.
	ctx.integrityPaths = ctx.preserve;
	ctx.harnessRel = [...new Set(ctx.preserve.map((p) => relativeOrNull(root, p)).filter(Boolean))];
	ctx.controlPaths = controlPaths(root, ctx.pipelineDir);
	if (ctx.binaryReviewFile) ctx.controlPaths.push(ctx.binaryReviewFile);
	ctx.diffProtectedPaths = [...ctx.integrityPaths, ...ctx.controlPaths];

	ctx.failed = [];
	ctx.globalRuns = 0;
	ctx.haltReason = "";

	return mainLoop(ctx);
}

function relativeOrNull(root, abs) {
	const rel = relative(root, abs).replace(/\\/g, "/");
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
	return rel;
}

async function mainLoop(ctx) {
	const { flags, stdout, stderr } = ctx;
	// A failed !command source is an error, never "no open issues" with status 0.
	let issues;
	try {
		issues = await guardControl(ctx.controlPaths, ctx.root, "issue source", () => ctx.issueSource.list());
	} catch (error) {
		if (error?.code === "SOURCE") {
			if (error.stderr) stderr.write(error.stderr);
			throw new Die(error.message);
		}
		throw new Die(error.message);
	}
	if (issues.length === 0) {
		// --issue naming something that is not open is a mistake, not a quiet no-op.
		if (flags.onlyIssue) {
			stderr.write(`error: --issue ${flags.onlyIssue} is not an open issue in ${ctx.issueSource.describe()}\n`);
			return 1;
		}
		stdout.write(`no open issues in ${ctx.issueSource.describe()}\n`);
		return 0;
	}
	let matched = 0;
	const notStarted = [];
	// Children of a split run under their parent, which resumes them; a child
	// named by --issue, or one whose parent is no longer open, runs on its own
	// under the parent's tree.
	const openIds = new Set(issues.map((i) => i.raw));
	const states = readAllStates(ctx.pipelineDir);
	for (const [id, state] of Object.entries(states)) if (state.error) throw new Die(`state ${id}: ${state.error}`);
	const ownerOf = (issue) => {
		const id = sanitizeIssueId(issue.raw);
		const owners = Object.entries(states).filter(([, s]) => Object.hasOwn(s.issues, id));
		if (owners.length > 1) throw new Die(`issue ${issue.raw} belongs to multiple state trees; repair the state before resuming`);
		if (owners.length) return owners[0][0];
		let current = issue;
		while (current.parent) {
			const parent = issues.find((i) => i.raw === current.parent);
			if (!parent) return sanitizeIssueId(current.parent);
			current = parent;
		}
		return sanitizeIssueId(current.raw);
	};
	for (const issue of issues) {
		const isChild = Boolean(issue.parent);
		if (flags.onlyIssue) {
			if (issue.raw !== flags.onlyIssue) continue;
		} else if (isChild && openIds.has(issue.parent)) continue;
		matched++;
		if (ctx.haltReason) {
			notStarted.push(issue.raw);
			continue;
		}
		if (ctx.maxRuns !== null && ctx.globalRuns >= ctx.maxRuns) {
			stderr.write(`global --max-runs ${ctx.maxRuns} reached\n`);
			break;
		}
		const gap = flags.dryRun ? null : unknownElsewhere(ctx, ownerOf(issue));
		if (gap) {
			ctx.haltReason = gap.reason;
			ctx.haltAdvice = gap.advice;
			ctx.haltExit = 1;
			notStarted.push(issue.raw);
			continue;
		}
		if (isChild) {
			const root = ownerOf(issue);
			const childId = sanitizeIssueId(issue.raw);
			stdout.write(`=== ${issue.raw} (child of ${issue.parent}) ===\n`);
			await processIssue(ctx, { ...issue, text: readChildBody(ctx, root, childId) }, { root, depth: childDepth(ctx, root, childId) });
			continue;
		}
		stdout.write(`=== ${issue.raw} ===\n`);
		await processIssue(ctx, issue, { root: ownerOf(issue), depth: 0 });
	}
	if (flags.onlyIssue && matched === 0) {
		stderr.write(`error: --issue ${flags.onlyIssue} is not an open issue in ${ctx.issueSource.describe()}\n`);
		return 1;
	}
	let rc = ctx.haltExit ?? 0;
	if (ctx.haltReason) {
		stderr.write(`stopped: ${ctx.haltReason}. ${ctx.haltAdvice ?? "Commit it before the next issue reviews it as its own diff."}\n`);
		if (notStarted.length) {
			stderr.write(`not started: ${notStarted.join(" ")}\n`);
			rc = 1;
		}
	}
	// A blocked or aborted issue is not "approved": the run exits non-zero.
	if (ctx.failed.length) {
		stderr.write(`blocked: ${ctx.failed.join(" ")}\n`);
		rc = 1;
	}
	return rc;
}

// Approval is retained when git fails, but the operational failure is never
// success, even for the last issue or a split-parent closing commit. Leave
// the approved work and checkbox changes intact for the operator to commit.
function commitApproval(ctx, args) {
	const result = commitApproved({ root: ctx.root, issueRel: ctx.issueRel, stderr: ctx.stderr, protectedPaths: ctx.diffProtectedPaths, ...args });
	if (!result.committed) {
		ctx.haltReason = `approved work of ${args.issueId} could not be committed (${result.reason}; see git output above)`;
		ctx.haltExit = 1;
	}
	return result;
}

// One role, one process, one fresh context. Reviewers stay independent
// because they are separate processes, not because we asked them to be.
async function runRole(ctx, { root, issueId, role, prompt, outPath, attemptTagText = "" }) {
	const model = ctx.models[role] ?? "default";
	const pdir = join(ctx.pipelineDir, "prompts", root);
	mkdirSync(pdir, { recursive: true });
	mkdirSync(join(outPath, ".."), { recursive: true });
	// One file per attempt, not one per role: the earlier prompts are exactly
	// what you want when debugging a retry loop.
	const ppath = join(pdir, `${issueId}-${role.replace(/\./g, "_")}${attemptTagText ? `-${attemptTagText}` : ""}-${ctx.runId}.txt`);
	writeFileSync(ppath, `${prompt}\n`);
	if (ctx.flags.dryRun) {
		ctx.stdout.write(`[dry-run] ${role} -> ${model} (prompt: ${ppath})\n`);
		ctx.logger.logEvent({ root, issue: issueId, role, model, status: "dry-run", prompt: ppath });
		return { status: 0, timedOut: false, stderr: "", firstLine: "" };
	}
	const result = await guardControl(ctx.controlPaths, ctx.root, role, () => invokeRole({
		spec: ctx.harnessSpec,
		role,
		model,
		promptText: `${prompt}\n`,
		outPath,
		cwd: ctx.root,
		trusted: ctx.trusted,
		timeoutMs: ctx.roleTimeoutSeconds * 1000,
		env: ctx.childEnv,
		usage: countsTokens(ctx),
	}));
	// The harness's stderr is kept next to its answer and its first line is
	// reported: a missing API key must read as a missing API key, not as an
	// implementer that wrote nothing.
	const errPath = `${outPath}.stderr`;
	const hasStderr = typeof result.stderr === "string" && result.stderr.trim() !== "";
	if (hasStderr) writeFileSync(errPath, result.stderr);
	else rmSync(errPath, { force: true });
	if (result.error) ctx.stderr.write(`warning: ${role} on ${result.harness}: ${result.error}\n`);
	else if (result.timedOut) {
		// A reviewer keeps the bytes it managed to emit; they are evidence, and
		// the seat is refused separately. Every other class loses its answer.
		const kept = role.startsWith("review.") ? "its verdict does not count, any finding it already wrote does" : "its answer is discarded";
		ctx.stderr.write(`warning: ${role} timed out after ${ctx.roleTimeoutSeconds}s; ${kept}\n`);
	}
	else if (result.status !== 0) {
		ctx.stderr.write(`warning: ${role} exited ${result.status}${result.firstLine ? `: ${result.firstLine}` : ""}${hasStderr ? ` (stderr in ${errPath})` : ""}\n`);
	}
	ctx.logger.logEvent({ root, issue: issueId, role, model, status: result.status, prompt: ppath, note: result.timedOut ? "timeout" : null, usage: countsTokens(ctx) && result.usage !== false ? (result.usage ?? "unknown") : null });
	if (countsTokens(ctx) && result.usage !== false && !result.usage?.complete) ctx.stderr.write(`warning: ${role} on ${model} reported no complete token usage; recorded as unknown\n`);
	return result;
}

// The one way a run starts model processes: accounted for, whatever the role.
async function runRoles(ctx, calls) {
	if (ctx.flags.dryRun) return Promise.allSettled(calls.map((call) => runRole(ctx, call)));
	return callModels(ctx, calls[0].root, calls.map((call) => () => runRole(ctx, call)));
}

async function runOne(ctx, call) {
	const [result] = await runRoles(ctx, [call]);
	if (result.status === "rejected") throw result.reason;
	return result.value;
}

function runOneChecked(ctx, call) {
	checkBudgets(ctx, call.root);
	return runOne(ctx, call);
}

function readText(path) {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

// The body of a sub-issue, written at split time next to the parent's work.
function readChildBody(ctx, root, childId) {
	return readText(join(ctx.pipelineDir, "work", root, "issues", `${childId}.md`)).replace(/\n$/, "");
}

// Depth of a child from its tree's state file; 1 when the state is not there
// yet (dry-run, or a hand-written child).
function childDepth(ctx, root, childId) {
	try {
		return attemptsOf(ctx.pipelineDir, root, childId).depth || 1;
	} catch {
		return 1;
	}
}

// Every child of a split, as the state file lists them, is done.
function allChildrenDone(ctx, root, issueId) {
	try {
		const state = loadState(ctx.pipelineDir, root);
		const ids = state.issues[issueId]?.children ?? [];
		return ids.length > 0 && ids.every((id) => state.issues[id]?.status === "done");
	} catch {
		return false;
	}
}

// Governance is byte-identical after a tool-bearing role, or the attempt is
// rejected and the files put back from the snapshot taken before the role.
// The snapshot before the role keeps content (in memory, or spilled under the
// work directory for big files); the one after is hash-only.
function governanceSnapshot(ctx, work) {
	const snapshot = takeSnapshot(ctx.integrityPaths, { spillDir: join(work, "gov-snapshot") });
	// A link out of the protected set is a way around the comparison below.
	const links = uncoveredLinks(snapshot);
	if (links.length) {
		throw new Die(`governance is reached through a link the integrity check cannot see through: ${links.map((l) => `${relative(ctx.root, l.path) || l.path} -> ${l.target}`).join(", ")}; replace it with the real file or directory (a link to another governance file is fine) and run again`);
	}
	return snapshot;
}

// A step that also changed a control file throws out of guardControl before
// integrityCheck can run, and the run stops on governance the step rewrote.
// Restore governance on that path too, then let the original error through.
async function restoringGovernance(ctx, before, phase, action) {
	try { return await action(); }
	catch (error) {
		if (!before) throw error;
		const diff = compareSnapshots(before, takeSnapshot(ctx.integrityPaths, { hashOnly: true }));
		if (diff.clean) throw error;
		const unrestored = restoreSnapshot(before, diff);
		const what = describeDiff(ctx.root, diff);
		const outcome = unrestored.length ? `restoration incomplete: ${unrestored.map((p) => relative(ctx.root, p)).join(", ")}` : "restored";
		error.message = `${error.message}\ngovernance modified during ${phase} too (${what}); ${outcome}`;
		throw error;
	}
}

function integrityCheck(ctx, before, role, work, attemptNo, issueId, root) {
	const after = takeSnapshot(ctx.integrityPaths, { hashOnly: true });
	const diff = compareSnapshots(before, after);
	if (diff.clean) {
		rmSync(join(work, "gov-snapshot"), { recursive: true, force: true });
		return true;
	}
	const unrestored = restoreSnapshot(before, diff);
	const what = describeDiff(ctx.root, diff);
	ctx.stderr.write(`governance modified by ${role} (${what}); reverted, retrying implementation\n`);
	if (unrestored.length) throw new Die(`governance restoration incomplete: ${unrestored.map((p) => relative(ctx.root, p)).join(", ")}; run stopped for inspection`);
	appendFileSync(join(work, "exclusions.md"), `--- attempt ${attemptNo} (governance modified) ---\nThe ${role} step changed governance files (${what}). They were restored. Change the code only; never edit governance files.\n\n`);
	ctx.logger.logEvent({ root, issue: issueId, role, model: ctx.models[role] ?? "default", status: "governance-modified", prompt: "-", note: what });
	rmSync(join(work, "gov-snapshot"), { recursive: true, force: true });
	return false;
}

// The paths that differ from HEAD and count as implementation: governance,
// .pipeline/, .pi/, the issue source and the wrapper excluded. Goes through
// the diff capture so the filter is the one the reviewers get.
function implementationChanges(ctx, out, issue = null) {
	const coverage = captureDiff({ root: ctx.root, out, maxBytes: ctx.diffMaxBytes, harnessRel: ctx.harnessRel, protectedPaths: ctx.diffProtectedPaths });
	if (issue && coverage.submodules?.length) pauseReview(ctx, issue.root, issue.issueId, coverage, out);
	const paths = readDiffPaths(`${out}.paths`);
	// captureDiff always writes the manifest siblings; this caller only wanted
	// the path list, so it takes all four away again instead of leaving
	// preexisting.patch.entries.json and blocked.patch.binary.json behind.
	for (const suffix of ["", ".paths", ".entries.json", ".binary.json"]) rmSync(`${out}${suffix}`, { force: true });
	return paths;
}

// A blocked issue must not hand its rejected tree to the next issue: the
// reviewers would judge that tree as the next issue's work, and the approve
// step would commit it. Same protection as take_over — governance, the issue
// source and the wrapper are copied out and written back.
function stashBlocked(ctx, { issueId, work }) {
	const paths = implementationChanges(ctx, join(work, "blocked.patch"));
	if (paths.length === 0) return false;
	ctx.stderr.write(`rejected work of ${issueId} is stashed so the next issue starts from HEAD: ${paths.join(" ")}\n`);
	const stashed = stashRejectedTree({ root: ctx.root, workDir: work, preserve: ctx.preserve, message: `pipeline: blocked ${issueId}-${ctx.runId}`, stderr: ctx.stderr, protectedPaths: ctx.diffProtectedPaths });
	// A refused stash leaves the rejected tree in place. The next issue would
	// review it as its own work and commit it on approval, so the run stops.
	if (!stashed) haltAfterFailedStash(ctx, `after blocking ${issueId}`);
	return stashed;
}

function haltAfterFailedStash(ctx, when) {
	if (ctx.haltReason) return;
	ctx.haltReason = `git stash failed ${when}; the rejected tree is still in the working tree`;
	ctx.haltAdvice = "Restore a clean tree (git stash, or git checkout -- . and git clean) before starting another run.";
	ctx.haltExit = 1;
}

// A gate or an implementer that moves HEAD has committed work nobody
// reviewed. The issue is blocked and the whole run stops; commits and the
// remaining edits stay in place for inspection.
function headMovedDuring(ctx, { headBefore, phase, role, issueId, root }) {
	const headAfter = hasHead(ctx.root) ? git(ctx.root, ["rev-parse", "HEAD"]).stdout.toString("utf8").trim() : "";
	if (headBefore === headAfter) return false;
	const reason = `HEAD moved during ${phase} (${headBefore.slice(0, 7)} -> ${headAfter.slice(0, 7) || "missing"}); committed changes have not been reviewed`;
	ctx.haltReason = reason;
	ctx.haltAdvice = "Inspect the unexpected commits and restore a reviewed baseline before starting another run.";
	blockIssue({ pipelineDir: ctx.pipelineDir, root, issueId, reason, memoryFile: ctx.memoryFile, stderr: ctx.stderr });
	ctx.logger.logEvent({ root, issue: issueId, role, model: ctx.models[role] ?? "default", status: "head-moved", prompt: "-", note: reason });
	ctx.failed.push(issueId);
	return true;
}

// A reviewer whose process failed did not complete a review. Its approval
// counts for nothing; a blocking finding it did write down is kept, because
// a finding is evidence whatever the exit code. Otherwise the file is emptied
// so the gate treats the reviewer as unavailable (retry, then panel floor).
function demoteFailedReviewer(ctx, { focus, file, result, label }) {
	if (!result.timedOut && result.status === 0) return true;
	if (hasBlockingFindings(ctx, file)) {
		ctx.stderr.write(`reviewer ${focus}${label} process failed; its blocking findings are kept, its verdict is not an approval\n`);
		return false;
	}
	ctx.stderr.write(`reviewer ${focus}${label} process failed; its output is discarded (a failed review cannot approve)\n`);
	writeFileSync(file, "");
	return false;
}

function hasBlockingFindings(ctx, file) {
	return Boolean(extractJson(readText(file))?.findings.some((f) => ctx.blocking.includes(severityOf(f)) || !KNOWN_SEVERITY.has(severityOf(f))));
}

async function processIssue(ctx, issue, place) {
	// A child runs inside its parent's tree, on the clock the parent started.
	const ownsClock = !ctx.clock;
	try {
		return await workOnIssue(ctx, issue, place);
	} catch (error) {
		if (!(error instanceof BudgetStop)) throw error;
		return stopOnBudget(ctx, error, { issueId: sanitizeIssueId(issue.raw), root: place.root });
	} finally {
		if (ownsClock) stopClock(ctx);
	}
}

// An exhausted budget ends the issue as the tree budget does. Unknown usage is
// no verdict on the issue: it pauses, keeps its work, and the run stops.
function stopOnBudget(ctx, { kind, message }, { issueId, root }) {
	if (kind === "exhausted") {
		// A pause that ends in an exhausted budget is over; its reason goes with it.
		setUsagePause(ctx.pipelineDir, root, issueId, null);
		blockIssue({ pipelineDir: ctx.pipelineDir, root, issueId, reason: message, memoryFile: ctx.memoryFile, stderr: ctx.stderr });
		ctx.stderr.write(`${message}\n`);
		stashBlocked(ctx, { issueId, work: join(ctx.pipelineDir, "work", issueId) });
		ctx.failed.push(issueId);
		return "failed";
	}
	// Said once in MEMORY.md, not again by every restart before the answer.
	if (!loadState(ctx.pipelineDir, root).issues[issueId]?.usage_pause) appendFileSync(ctx.memoryFile, quoteDecisionMarkers(`\n## Usage pause — ${issueId} (${isoDate()})\n\n${message}\n`));
	setUsagePause(ctx.pipelineDir, root, issueId, message);
	throw new Die(message);
}

async function workOnIssue(ctx, issue, { root, depth }) {
	const { flags, stdout, stderr, config } = ctx;
	const issueLine = issue.text ? `${issue.line}\n\n${issue.text}` : issue.line;
	const issueRaw = issue.raw;
	if (ctx.maxRuns !== null && ctx.globalRuns >= ctx.maxRuns) {
		stderr.write(`global --max-runs ${ctx.maxRuns} reached; skipping ${issueRaw}\n`);
		return "skipped";
	}
	const issueId = sanitizeIssueId(issueRaw);
	if (!issueId) {
		stderr.write(`cannot derive an issue id from: ${issue.line}\n`);
		ctx.failed.push(issue.line);
		return "failed";
	}
	const work = join(ctx.pipelineDir, "work", issueId);
	mkdirSync(work, { recursive: true });

	// ctrlAttempts routes (implement below max_attempts_implement); a take_over
	// raises it without an attempt. implRuns counts the implement attempts that
	// ran, and is null for a state that predates that counter. Attempt numbers,
	// blockers and status all count runs, never the routing value.
	let ctrlAttempts = 0;
	let masterAttempts = 0;
	let implRuns = 0;
	const ranAttempts = () => (implRuns ?? ctrlAttempts) + masterAttempts;
	if (!flags.dryRun) {
		// init reads the contract for the tree budget. Resume: counters come
		// back from the state file, not from this run.
		initState(ctx.pipelineDir, root, config);
		setIssueStatus(ctx.pipelineDir, root, issueId);
		const a = attemptsOf(ctx.pipelineDir, root, issueId);
		ctrlAttempts = a.controller;
		masterAttempts = a.master;
		implRuns = a.implementRuns;
		const saved = loadState(ctx.pipelineDir, root).issues[issueId];
		if (!saved.contributors) {
			setContributors(ctx.pipelineDir, root, issueId, [
				...(ctrlAttempts ? [ctx.models.implement ?? "default"] : []),
				...(masterAttempts ? [ctx.models.implement_master ?? "default"] : []),
			]);
		}
		if (a.status === "blocked" || a.status === "done") {
			stdout.write(`skip ${issueId} (status: ${a.status})\n`);
			// Named by --issue, a blocked issue was asked for and not processed;
			// a scheduler must not read that as success. A full run keeps
			// skipping old blocks without failing on them.
			if (a.status === "blocked" && issueRaw === flags.onlyIssue) {
				stderr.write(`${issueId} is blocked; reopen it with \`node "${fileURLToPath(new URL("../governance.mjs", import.meta.url))}" state issue .pipeline ${root} ${issueId} open\` before running it again\n`);
				ctx.failed.push(issueId);
			}
			return a.status;
		}
		startClock(ctx, root);
		if (saved.usage_pause) {
			checkBudgets(ctx, root);
			setUsagePause(ctx.pipelineDir, root, issueId, null);
			stderr.write(`usage pause resolved for ${issueId}; resuming implementation\n`);
		} else if (a.status === "paused") {
			const out = join(work, "diff.patch");
			const coverage = captureDiff({ root: ctx.root, out, maxBytes: ctx.diffMaxBytes, harnessRel: ctx.harnessRel, binaryReviews: ctx.binaryReviews, protectedPaths: ctx.diffProtectedPaths });
			if (coverage.truncated.length || coverage.omitted.length) throw new Die(reviewPauseReason(issueId, coverage, out));
			setReviewPause(ctx.pipelineDir, root, issueId, null);
			stderr.write(`review pause resolved for ${issueId}; resuming implementation\n`);
		}
		// An interrupted split: the parent is not implemented again, its open
		// children are, and the parent closes when every child is done.
		if (a.status === "split") {
			const children = await openChildren(ctx, { issueRaw, root });
			stderr.write(`resuming split ${issueId}: ${children.length} open sub-issue(s)\n`);
			return finishChildren(ctx, { issue, issueId, issueRaw, root, depth: a.depth ?? depth, work, children });
		}
	}
	const exclusionsFile = join(work, "exclusions.md");
	const findingsFile = join(work, "findings.md");
	if (!existsSync(exclusionsFile)) writeFileSync(exclusionsFile, ""); // resume keeps tool output of earlier attempts
	if (!existsSync(findingsFile)) writeFileSync(findingsFile, ""); // gate findings: never displaced by the line cap
	// A fresh issue should start from a clean tree. Whatever already differs
	// from HEAD lands in this issue's review diff and is judged as its work.
	if (!flags.dryRun && ranAttempts() === 0) {
		const paths = implementationChanges(ctx, join(work, "preexisting.patch"), { root, issueId });
		if (paths.length > 0) {
			stderr.write(`warning: the working tree already differs from HEAD before the first attempt of ${issueId}; those changes will be reviewed as this issue's work — commit or stash them first: ${paths.join(" ")}\n`);
		}
	}
	// stderr once per issue: the run log records every attempt, the operator
	// does not need the same warning on every retry.
	let independenceWarned = false;
	let panelShortStreak = 0;
	// Consecutive attempts whose reviewer output could not be fully processed.
	let unprocessedStreak = 0;
	// Consecutive implementer processes that exited non-zero and wrote
	// nothing: a harness or credential problem, not six attempts' worth of
	// quality signal.
	let harnessFailStreak = 0;
	const researchFile = join(work, "research.md");

	for (;;) {
		if (ctx.maxRuns !== null && ctx.globalRuns >= ctx.maxRuns) {
			stderr.write(`global --max-runs ${ctx.maxRuns} reached; stopping ${issueId}\n`);
			return "skipped";
		}
		// Budget is checked before the attempt, never after, and before research:
		// a take_over or a split on the last attempt drops the research cache, and
		// regenerating it would be a model call for an attempt that cannot start.
		if (!flags.dryRun) {
			let budget;
			try {
				budget = budgetOf(ctx.pipelineDir, root);
			} catch (error) {
				stderr.write(`state store error: budget check failed (${error.message})\n`);
				ctx.failed.push(issueId);
				return "failed";
			}
			if (budget.exhausted) {
				blockIssue({
					pipelineDir: ctx.pipelineDir,
					root,
					issueId,
					reason: `Tree budget exhausted after ${implRuns === null ? `an implement path counter of ${ctrlAttempts}` : `${implRuns} implement`} and ${masterAttempts} implement_master attempts.`,
					memoryFile: ctx.memoryFile,
					stderr,
				});
				stashBlocked(ctx, { issueId, work });
				ctx.failed.push(issueId);
				return "failed";
			}
			checkBudgets(ctx, root);
		}

		// Research runs once per issue and is cached. take_over deletes the
		// file so the next pass does not inherit the failed approach — that
		// regeneration must happen inside the loop, not only before it.
		if (!existsSync(researchFile) || readFileSync(researchFile).length === 0) {
			const before = flags.dryRun ? null : governanceSnapshot(ctx, work);
			await restoringGovernance(ctx, before, "research", () => runOne(ctx, {
				root,
				issueId,
				role: "research",
				prompt: buildResearchPrompt({
					issueLine,
					soulFile: ctx.soulFile,
					memoryFile: ctx.memoryFile,
					issueId,
					historyMax: ctx.blockerHistoryMax,
					historyMaxBytes: ctx.blockerHistoryMaxBytes,
				}),
				outPath: researchFile,
			}));
			if (before) integrityCheck(ctx, before, "research", work, ranAttempts(), issueId, root);
		}

		const attemptN = ranAttempts() + 1;
		const att = attemptTag(attemptN);
		let role = "implement";
		let left = ctx.maxImplement - ctrlAttempts;
		if (ctrlAttempts >= ctx.maxImplement) {
			role = "implement_master";
			left = ctx.maxMaster - masterAttempts;
			if (masterAttempts >= ctx.maxMaster) {
				// The blocker is what the next attempt must not repeat: the
				// review findings (prose, no line numbers) and only the tail of
				// the tool log — not the whole log, which re-enters every later
				// prompt via MEMORY.md.
				blockIssue({
					pipelineDir: ctx.pipelineDir,
					root,
					issueId,
					reason: `Rejected at master review ${masterAttempts} times.\n\nUnresolved review findings:\n${readText(findingsFile)}\n\nLast tool output and master notes:\n${tailLines(readText(exclusionsFile), 40)}`,
					memoryFile: ctx.memoryFile,
					stderr,
				});
				stashBlocked(ctx, { issueId, work });
				ctx.failed.push(issueId);
				return "failed";
			}
		}

		// Research may have used the rest, and no attempt is reserved for a call
		// that cannot start.
		if (!flags.dryRun) checkBudgets(ctx, root);
		// A role must leave HEAD unchanged, even when some edits remain uncommitted.
		// Reserve durably before starting: crashes/timeouts still spend this attempt.
		if (!flags.dryRun) recordAttempt(ctx.pipelineDir, root, issueId, role === "implement" ? "controller" : "master", ctx.models[role] ?? "default");
		const headBefore = hasHead(ctx.root) ? git(ctx.root, ["rev-parse", "HEAD"]).stdout.toString("utf8").trim() : "";
		const before = flags.dryRun ? null : governanceSnapshot(ctx, work);
		const impl = await restoringGovernance(ctx, before, role, () => runOne(ctx, {
			root,
			issueId,
			role,
			prompt: buildImplementPrompt({
				issueLine,
				researchFile,
				exclusionsText: readText(exclusionsFile),
				exclusionsMaxLines: ctx.exclusionsMaxLines,
				attemptsLeft: left,
				findingsText: readText(findingsFile),
				issueId,
				soulFile: ctx.soulFile,
				memoryFile: ctx.memoryFile,
				historyMax: ctx.blockerHistoryMax,
				historyMaxBytes: ctx.blockerHistoryMaxBytes,
			}),
			outPath: join(work, "implement.log"),
			attemptTagText: att,
		}));
		if (role === "implement") {
			ctrlAttempts++;
			if (implRuns !== null) implRuns++;
		} else masterAttempts++;
		ctx.globalRuns++;
		const attemptNo = ranAttempts();
		const integrityOk = !before || integrityCheck(ctx, before, role, work, attemptNo, issueId, root);
		// Preserve commits and uncommitted work for inspection. Continuing or
		// stashing against the new HEAD would hide the unreviewed changes.
		if (!flags.dryRun && headMovedDuring(ctx, { headBefore, phase: role, role, issueId, root })) return "failed";
		if (!integrityOk) continue;

		// Deterministic gates first. A gate failure must not consume a review
		// cycle. The failure output goes into exclusions.md — without it the
		// retry re-runs the identical prompt, learns nothing, and burns the
		// whole tree budget.
		if (!flags.dryRun && ctx.gates.length > 0) {
			// The gates run project commands, and the implementer writes the
			// scripts those commands call. So the same two checks as after the
			// implementer, on a fresh snapshot: governance byte-identical, HEAD
			// unmoved. A committed file would otherwise vanish from the review
			// diff, which compares the working tree with HEAD.
			const beforeGates = governanceSnapshot(ctx, work);
			let gateFailed = false;
			for (const gate of ctx.gates) {
				const r = await restoringGovernance(ctx, beforeGates, `gate ${gate.name}`, () => guardControl(ctx.controlPaths, ctx.root, `gate ${gate.name}`, () => runShell(gate.run, { cwd: ctx.root, env: ctx.childEnv, timeoutMs: ctx.gateTimeoutSeconds * 1000 })));
				const log = join(work, `${gate.name}.log`);
				writeFileSync(log, r.combined);
				if (!r.timedOut && r.status === 0) continue;
				const what = r.timedOut ? `timed out after ${ctx.gateTimeoutSeconds}s` : "failed";
				stderr.write(`${gate.name} ${what}; feeding the output back and retrying implementation\n`);
				// Head and tail of the log: a test runner prints its summary last.
				appendFileSync(exclusionsFile, `--- ${gate.name} ${what} (attempt ${attemptNo}) ---\n${headTail(r.combined.toString("utf8"), 20, 60)}\n\n`);
				gateFailed = true;
				break;
			}
			const gatesClean = integrityCheck(ctx, beforeGates, "gate", work, attemptNo, issueId, root);
			if (headMovedDuring(ctx, { headBefore, phase: "the gates", role: "gate", issueId, root })) return "failed";
			if (gateFailed || !gatesClean) continue;
		}

		const diffFile = join(work, "diff.patch");
		const coverage = captureDiff({ root: ctx.root, out: diffFile, maxBytes: ctx.diffMaxBytes, harnessRel: ctx.harnessRel, binaryReviews: ctx.binaryReviews, protectedPaths: ctx.diffProtectedPaths });
		if (!flags.dryRun && (coverage.truncated.length || coverage.omitted.length)) {
			pauseReview(ctx, root, issueId, coverage, diffFile);
		}

		// Empty diff is fail-closed: "nothing to find" is not "no findings".
		if (!flags.dryRun && readFileSync(diffFile).length === 0) {
			const harnessFailed = !impl.timedOut && impl.status !== 0;
			const exitNote = `exited ${impl.status}${impl.firstLine ? ` (${impl.firstLine})` : ""}`;
			let reason;
			if (impl.timedOut) {
				reason = `The implementer timed out after ${ctx.roleTimeoutSeconds}s and the working tree was unchanged.`;
			} else if (harnessFailed) {
				reason = `The implementer process ${exitNote} and the working tree was unchanged. That is a harness or credential problem, not an implementation attempt.`;
			} else {
				reason = "The working tree was unchanged. Leave the implementation uncommitted.";
			}
			harnessFailStreak = harnessFailed ? harnessFailStreak + 1 : 0;
			stderr.write("empty diff; retrying implementation\n");
			appendFileSync(exclusionsFile, `--- attempt ${attemptNo} (empty diff) ---\n${reason}\n\n`);
			if (harnessFailStreak >= 2) {
				const why = `Configuration error: two consecutive implementation attempts ended with the harness process having ${exitNote} and an unchanged working tree. This is a harness or credential problem, not a code-quality signal. Check the harness binary, the model ids in ${ctx.agentsFile} and the API keys; the harness's stderr is kept under ${work}.`;
				stderr.write(`${why}\n`);
				blockIssue({ pipelineDir: ctx.pipelineDir, root, issueId, reason: why, memoryFile: ctx.memoryFile, stderr });
				stashBlocked(ctx, { issueId, work });
				ctx.failed.push(issueId);
				return "failed";
			}
			continue;
		}
		harnessFailStreak = 0;
		const diffText = readFileSync(diffFile, "utf8");

		// Three reviewers, three processes, in parallel, no shared verdicts.
		// no_self_review: the model that wrote the diff never reviews it. Two
		// roles that both resolve to "default" are in fact the same model, but
		// the drop compares refs and an unset ref carries no identity to
		// compare, so it cannot fire on exactly that pair. `ran` records
		// exactly the reviewers started in THIS attempt — gate,
		// master and the retry loop consume this list, never a directory glob.
		const implModel = ctx.models[role] ?? "default";
		const contributors = flags.dryRun ? [implModel] : loadState(ctx.pipelineDir, root).issues[issueId].contributors ?? [implModel];
		if (!flags.dryRun) checkBudgets(ctx, root);
		const ran = [];
		// Reviewers and the master are launched without write tools, but that is
		// the harness's promise. The files are the engine's own check, as after
		// the implementer: a panel that rewrote governance has not approved.
		const beforeReview = flags.dryRun ? null : governanceSnapshot(ctx, work);
		let unmappedN = 0;
		const launches = [];
		const FOCI = ["security", "quality", "correctness"];
		const isSelfReview = (rmodel) => contributors.some((model) => model !== "default" && modelIdentity(rmodel) === modelIdentity(model));
		const selfN = ctx.noSelfReview ? FOCI.filter((focus) => isSelfReview(ctx.models[`review.${focus}`] ?? "default")).length : 0;
		// Model diversity is a recommendation, never a knockout: when dropping
		// the self-reviewers would leave fewer than MIN_REVIEWERS, they review
		// anyway and the master is told so. A single-model setup still runs.
		const keepSelf = selfN > 0 && FOCI.length - selfN < ctx.minReviewers;
		if (keepSelf && !independenceWarned) {
			stderr.write(`warning: no_self_review would leave ${FOCI.length - selfN} of ${FOCI.length} reviewers, below MIN_REVIEWERS (${ctx.minReviewers}); ${selfN} reviewer(s) on the implementer's model review this diff anyway. Map reviewers to other models for an independent panel\n`);
		}
		for (const focus of FOCI) {
			const rmodel = ctx.models[`review.${focus}`] ?? "default";
			if (rmodel === "default") unmappedN++;
			const rfile = join(work, `review-${focus}.json`);
			if (keepSelf && isSelfReview(rmodel)) {
				ctx.logger.logEvent({ root, issue: issueId, role: `review.${focus}`, model: rmodel, status: "self-review-kept", prompt: "-" });
			} else if (ctx.noSelfReview && isSelfReview(rmodel)) {
				stderr.write(`no_self_review: reviewer ${focus} dropped — ${rmodel} implemented this diff\n`);
				ctx.logger.logEvent({ root, issue: issueId, role: `review.${focus}`, model: rmodel, status: "dropped-self-review", prompt: "-" });
				// A leftover file is a verdict on a different diff by a reviewer
				// that is now disqualified. Remove it so nothing downstream reads it.
				if (!flags.dryRun) rmSync(rfile, { force: true });
				continue;
			}
			ran.push({ focus, file: rfile });
			launches.push({
				root,
				issueId,
				role: `review.${focus}`,
				prompt: buildReviewPrompt({ focus, issueLine, diffText, soulFile: ctx.soulFile }),
				outPath: rfile,
				attemptTagText: att,
			});
		}
		const settled = launches.length ? await runRoles(ctx, launches) : [];
		const failed = settled.find((r) => r.status === "rejected");
		if (failed) await restoringGovernance(ctx, beforeReview, "review", () => { throw failed.reason; });
		const launched = settled.map((r) => r.value);
		// `launches` and `ran` are pushed together, so they align by index.
		if (!flags.dryRun) ran.forEach((r, i) => { r.available = demoteFailedReviewer(ctx, { focus: r.focus, file: r.file, result: launched[i], label: "" }); });
		const ranN = ran.length;

		// Three states, three sentences. Never a default that claims a check
		// which did not run.
		let independenceNote;
		if (!ctx.noSelfReview) independenceNote = "Panel independence: no_self_review is off; independence is not checked.";
		else if (ranN === 0) independenceNote = "Panel independence: no reviewer ran this attempt; the decision rests on the deterministic gate.";
		else if (keepSelf) {
			independenceNote = `Panel independence: ${selfN} of ${ranN} reviewers run on the model that wrote this diff, because dropping them would leave too few reviewers. Independence is not verified for this attempt — weigh the reviewer agreement accordingly.`;
		} else if (unmappedN > 0) {
			independenceNote = `Panel independence: ${unmappedN} of ${ranN} reviewers ran on pi's unmapped default model, which may be the model that wrote this diff. Independence is not verified for this attempt — weigh the reviewer agreement accordingly.`;
		} else independenceNote = "Panel independence: every reviewer ran on an explicitly mapped model.";
		if (!independenceWarned) {
			if (!ctx.noSelfReview) {
				stderr.write(`warning: ${independenceNote}\n`);
				if (unmappedN > 0) ctx.logger.logEvent({ root, issue: issueId, role: "review", model: "default", status: "independence-unverified", prompt: "-" });
			} else if (ranN === 0) {
				stderr.write(`warning: ${independenceNote}\n`);
			} else if (unmappedN > 0) {
				stderr.write(`warning: ${unmappedN} of ${ranN} reviewers are unmapped (default model); no_self_review cannot verify independence — map models.review.* in ${ctx.agentsFile}\n`);
				ctx.logger.logEvent({ root, issue: issueId, role: "review", model: "default", status: "independence-unverified", prompt: "-" });
			}
			independenceWarned = true;
		}

		if (flags.dryRun) {
			// These prompts need the panel's verdicts, so a dry-run cannot render
			// them — but their routing is exactly what the operator checks here.
			const later = [
				["master_review", "prompt needs the reviewers' verdicts"],
				...(role === "implement" ? [["implement_master", "runs after max_attempts_implement rejected attempts"]] : []),
			];
			for (const [r, why] of later) stdout.write(`[dry-run] ${r} -> ${ctx.models[r] ?? "default"} (not rendered: ${why})\n`);
			stdout.write(`[dry-run] stopping after one pass for ${issueId}\n`);
			return "dry-run";
		}

		// One retry per reviewer whose output is not parseable JSON. Still
		// unparseable afterwards: the gate treats the reviewer as unavailable
		// and gates on the rest — down to MIN_REVIEWERS, below which it blocks.
		// The retry is a fresh process with no memory of the first pass; a
		// cleaner parse that carries less severe findings is not a better
		// review, it is a lost finding — strictest wins here as everywhere.
		for (const r of ran) {
			if (!existsSync(r.file)) continue;
			const check = checkReviewerText(readText(r.file));
			if (check.exit === 0 && r.available) continue;
			stderr.write(`reviewer ${r.focus} did not return a usable verdict; one retry with an explicit reminder\n`);
			const retryFile = `${r.file}.retry`;
			const retried = await restoringGovernance(ctx, beforeReview, "review", () => runOneChecked(ctx, {
				root,
				issueId,
				role: `review.${r.focus}`,
				prompt: buildReviewPrompt({ focus: r.focus, issueLine, diffText, soulFile: ctx.soulFile }) + REVIEW_REMINDER,
				outPath: retryFile,
				attemptTagText: `${att}-retry`,
			}));
			const available = demoteFailedReviewer(ctx, { focus: r.focus, file: retryFile, result: retried, label: " (retry)" });
			// Answer selection controls the panel seat only. Findings from both
			// processes survive even when the retry is malformed or discarded.
			r.evidenceFile = `${r.file}.evidence`;
			writeFileSync(r.evidenceFile, JSON.stringify({ role: r.focus, evidence_only: true, findings: [
				...(extractJson(readText(r.file))?.findings ?? []),
				...(extractJson(readText(retryFile))?.findings ?? []),
			] }));
			const again = existsSync(retryFile) ? checkReviewerText(readText(retryFile)) : { exit: 1, worst: -1 };
			const preservesBlocking = !hasBlockingFindings(ctx, r.file) || hasBlockingFindings(ctx, retryFile);
			if ((rankOfCheck(again.exit) > rankOfCheck(check.exit) || (!r.available && available && again.exit === 0)) && again.worst >= check.worst && preservesBlocking) {
				stderr.write(`reviewer ${r.focus} retry taken (check ${check.exit} -> ${again.exit}, worst severity rank ${check.worst} -> ${again.worst})\n`);
				writeFileSync(r.file, readText(retryFile));
				r.available = available;
			} else {
				stderr.write(`reviewer ${r.focus} retry discarded (check ${check.exit} -> ${again.exit}, worst severity rank ${check.worst} -> ${again.worst}); keeping the original\n`);
			}
			rmSync(retryFile, { force: true });
			rmSync(`${retryFile}.stderr`, { force: true });
		}

		if (!integrityCheck(ctx, beforeReview, "review", work, attemptNo, issueId, root)) continue;

		// Gate and master consume exactly this attempt's reviewers.
		let gateStatus = 0;
		let reviewersJson;
		// The gate result stays in memory; gate.json is its record for the
		// operator and the findings prose, not something to parse back.
		let gateResult;
		const gateFile = join(work, "gate.json");
		if (ranN > 0) {
			const g = runGate({ files: ran.map((r) => r.file), evidenceFiles: ran.flatMap((r) => r.evidenceFile ? [r.evidenceFile] : []), unavailableFiles: ran.filter((r) => !r.available).map((r) => r.file), blocking: ctx.blocking, followup: ctx.followup, minReviewers: ctx.minReviewers });
			gateResult = g.result;
			writeFileSync(gateFile, `${JSON.stringify(gateResult, null, 2)}\n`);
			gateStatus = g.exit;
			const concat = Buffer.concat(ran.flatMap((r) => [r.file, ...(r.evidenceFile ? [r.evidenceFile] : [])]).map((file) => existsSync(file) ? readFileSync(file) : Buffer.alloc(0)));
			writeFileSync(join(work, "reviewers.json"), concat);
			reviewersJson = concat.toString("utf8");
			const capped = capUtf8(concat, ctx.reviewersMaxBytes, `[reviewer JSON truncated at ${ctx.reviewersMaxBytes} bytes; full files are in ${work}]`);
			if (capped.truncated) {
				writeFileSync(join(work, "reviewers.trunc"), capped.text);
				reviewersJson = capped.text;
			}
		} else {
			// Every reviewer was dropped this attempt. Gating on nothing is not a gate.
			gateResult = allDroppedGate(ctx.minReviewers);
			writeFileSync(gateFile, `${JSON.stringify(gateResult)}\n`);
			gateStatus = 4;
			reviewersJson = "(no reviewer output: every reviewer was dropped by no_self_review in this attempt)";
		}

		// Reviewer output that could not be fully processed blocks the attempt
		// on purpose: what the scan did not reach may be the critical nobody
		// read, and a clean retry is a different answer, not proof about the
		// first. But it is a format problem, and the implementer cannot fix a
		// reviewer's formatting — left alone it would spend every attempt of
		// the tree on it. Same shape as the two streaks above: the second one
		// in a row ends the issue naming the real cause.
		const unprocessed = gateResult.blocking.some((f) => severityOf(f) === UNPROCESSED_SEVERITY);
		if (unprocessed) {
			stderr.write(`reviewer output could not be fully processed; this attempt cannot be approved (a severity outside every parseable object, or the JSON scan limit)\n`);
		}
		unprocessedStreak = unprocessed ? unprocessedStreak + 1 : 0;
		if (unprocessedStreak >= 2) {
			const reason = `Configuration error: two consecutive attempts carried reviewer output that could not be fully processed. A severity key sat outside every parseable object — a reviewer quoting JSON out of the diff does this — or the JSON scan limit was reached. It is a reviewer format problem, not a code-quality signal, and no implementation can clear it. Check models.review.* in ${ctx.agentsFile}; a reviewer must answer with one JSON object and must not quote JSON from the diff.`;
			stderr.write(`${reason}\n`);
			blockIssue({ pipelineDir: ctx.pipelineDir, root, issueId, reason, memoryFile: ctx.memoryFile, stderr });
			stashBlocked(ctx, { issueId, work });
			ctx.failed.push(issueId);
			return "failed";
		}

		// Two consecutive attempts below MIN_REVIEWERS are a broken setup, not a
		// quality signal. Abort before the master of the second.
		const reviewersUsed = gateResult.reviewers_used;
		panelShortStreak = reviewersUsed < ctx.minReviewers ? panelShortStreak + 1 : 0;
		if (panelShortStreak >= 2) {
			const reason = `Configuration error: two consecutive attempts had fewer than ${ctx.minReviewers} parseable reviewers (last attempt: ${reviewersUsed}). This is a broken review setup, not a code-quality signal. Map models.review.* in ${ctx.agentsFile} and ensure reviewers emit JSON.`;
			stderr.write(`${reason}\n`);
			blockIssue({ pipelineDir: ctx.pipelineDir, root, issueId, reason, memoryFile: ctx.memoryFile, stderr });
			stashBlocked(ctx, { issueId, work });
			ctx.failed.push(issueId);
			return "failed";
		}

		// No model aggregates between panel and master: the deterministic gate
		// has merged the findings, and the master reads the originals as well.
		// The gate goes in as its compact form under its own byte cap, the same
		// size as the reviewer block's: blockers first, each with a clipped
		// rationale, so a blocker cut out of the reviewer block still reaches
		// the master with its reason. gate.json on disk keeps everything.
		const gateText = gateTextForPrompt(gateResult, ctx.reviewersMaxBytes, gateFile);
		const splitAllowed = depth < ctx.maxSplitDepth && typeof ctx.issueSource.create === "function";
		const masterFile = join(work, "master.txt");
		const beforeMaster = governanceSnapshot(ctx, work);
		const masterRun = await restoringGovernance(ctx, beforeMaster, "master_review", () => runOneChecked(ctx, {
			root,
			issueId,
			role: "master_review",
			prompt: buildMasterPrompt({
				issueLine,
				diffText,
				reviewersJson,
				gateJson: gateText,
				independenceNote,
				attempt: attemptNo,
				splitAllowed,
			}),
			outPath: masterFile,
			attemptTagText: att,
		}));
		if (!integrityCheck(ctx, beforeMaster, "master_review", work, attemptNo, issueId, root)) continue;

		const verdict = parseMasterDecision(readText(masterFile));
		let decision = verdict.decision;
		if (verdict.note) stderr.write(`master review: ${verdict.note}\n`);
		// A master whose process failed did not decide. Its "approve" or
		// "split" is not acted on; a reject or take_over it wrote stands,
		// because neither releases work.
		if ((masterRun.timedOut || masterRun.status !== 0) && (decision === "approve" || decision === "split")) {
			stderr.write(`master review process failed (exit ${masterRun.timedOut ? "timeout" : masterRun.status}); a failed master cannot ${decision} — treating it as reject\n`);
			appendFileSync(exclusionsFile, `--- attempt ${attemptNo} (master process failed) ---\nThe master review process exited abnormally; its decision was not applied.\n\n`);
			decision = "reject";
		}
		if (decision === "split" && !splitAllowed) {
			stderr.write(`master review asked to split ${issueId}, but ${depth >= ctx.maxSplitDepth ? `max_split_depth (${ctx.maxSplitDepth}) is reached` : "the issue source cannot create sub-issues"}; treating it as reject\n`);
			appendFileSync(exclusionsFile, `--- attempt ${attemptNo} (split refused) ---\nThe master asked to split this issue, which is not possible here. Solve it in one diff.\n\n`);
			decision = "reject";
		}

		if (decision === "approve" && gateStatus === 0) {
			if (ctx.issueSource.kind === "file" && !(await ctx.issueSource.markDone(issueRaw))) throw new Die(`approved issue ${issueRaw} could not be marked done; no commit created`);
			setIssueStatus(ctx.pipelineDir, root, issueId, "done");
			stdout.write(`approved: ${issueId}\n`);
			if (ctx.issueSource.kind !== "file") await ctx.issueSource.markDone(issueRaw);
			recordFollowups(ctx, { issueId, gateFile });
			if (ctx.commitApproved) {
				commitApproval(ctx, { issueId, issueLine: issue.line, pathsFile: `${diffFile}.paths`, reviewed: coverage.reviewed });
			} else {
				ctx.haltReason = `COMMIT_APPROVED=0: approved work of ${issueId} is left uncommitted`;
			}
			if (flags.autoMerge) stderr.write("auto-merge: not implemented in the reference script — adapt this step\n");
			return "done";
		}

		if (decision === "split") {
			return splitIssue(ctx, { issue, issueId, issueRaw, root, depth, work, subIssues: verdict.split, findingsFile, exclusionsFile, attemptNo, decision });
		}

		if (decision === "take_over") {
			stderr.write("master review takes over: implement_master re-implements from the issue, with the findings so far attached\n");
			// Implement retries repair in place. take_over promised a fresh
			// start — stash the rejected tree so the stronger model does not
			// inherit it.
			const fresh = stashRejectedTree({ root: ctx.root, workDir: work, preserve: ctx.preserve, message: `pipeline: pre-take_over ${issueId}-${ctx.runId}`, stderr, protectedPaths: ctx.diffProtectedPaths });
			// A refused stash leaves the rejected tree in place, and implement_master
			// would build on exactly the approach the master threw out. Stop before
			// escalating, like a refused stash after a block or before a split.
			if (!fresh) {
				haltAfterFailedStash(ctx, `before the take_over of ${issueId}`);
				return "halted";
			}
			setContributors(ctx.pipelineDir, root, issueId, []);
			// Raise only, like escalate(): a lowered ceiling must not renumber
			// attempts that already ran.
			ctrlAttempts = Math.max(ctrlAttempts, ctx.maxImplement);
			escalate(ctx.pipelineDir, root, issueId, config);
			// The cached research shaped the failed approach. Drop it so the
			// master path gathers context again instead of inheriting it.
			rmSync(researchFile, { force: true });
		}

		appendFileSync(findingsFile, `--- attempt ${attemptNo} (decision: ${decision}) ---\n${findingsToProse(gateFile)}`);
		appendFileSync(exclusionsFile, `--- attempt ${attemptNo} (decision: ${decision}) ---\n--- master ---\n${excerpt(masterFile, 40)}\n`);
	}
}

// Findings at a follow-up severity do not block the approval, and they are the
// only review output that outlives the issue. gate.json holds them under the
// gitignored `.pipeline/`, which is not where a human looks for what the
// project still owes — so an approval appends them to MEMORY.md as engine
// history, next to blockers and pauses. The text is written by reviewers:
// quoted decision markers are escaped, exactly as in a blocker.
function recordFollowups(ctx, { issueId, gateFile }) {
	const list = followupsToProse(gateFile);
	if (!list) return;
	appendFileSync(
		ctx.memoryFile,
		quoteDecisionMarkers(`\n## Follow-ups — ${issueId} (${isoDate()})\n\nAccepted with the approval; triage into the backlog by hand.\n${list}`),
	);
	ctx.stderr.write(`follow-ups of ${issueId} recorded in ${ctx.memoryFile}\n`);
}

function pauseReview(ctx, root, issueId, coverage, out) {
	const reason = reviewPauseReason(issueId, coverage, out);
	setReviewPause(ctx.pipelineDir, root, issueId, reason);
	appendFileSync(ctx.memoryFile, quoteDecisionMarkers(`\n## Review pause — ${issueId}\n\n${reason}\n`));
	throw new Die(reason);
}

function reviewPauseReason(issueId, coverage, out) {
	const binary = coverage.omitted.filter((p) => Object.hasOwn(coverage.binary ?? {}, p));
	const submodules = coverage.submodules ?? [];
	const text = [...coverage.truncated, ...coverage.omitted.filter((p) => !binary.includes(p) && !submodules.includes(p))];
	return `incomplete review diff for ${issueId}: ${[...text, ...binary, ...submodules].join(", ")}. Paused; work is retained and unchanged restarts spend no implementation budget. ` +
		(text.length ? "Text content: reduce the change or raise DIFF_MAX_BYTES, then resume. " : "") +
		(submodules.length ? "Submodule changes are not supported by automatic review. Review and commit those changes separately, then resume the remaining implementation; increasing DIFF_MAX_BYTES or a binary receipt cannot approve a submodule. " : "") +
		(binary.length ? `Binary content needs human review: inspect the exact Git blobs in ${out}.entries.json, then copy ${out}.binary.json outside the repository, set approved to true and resume with BINARY_REVIEW_FILE pointing to that receipt. See operations.md, Binary review.` : "");
}

// The master split the issue: create the children in the issue source,
// register them in the parent's tree (same budget, attempts of their own),
// and run them now. The parent is done when every child is.
async function splitIssue(ctx, { issue, issueId, issueRaw, root, depth, work, subIssues, findingsFile, exclusionsFile, attemptNo }) {
	const { stderr } = ctx;
	const children = [];
	for (const sub of subIssues) {
		const childRaw = await ctx.issueSource.create({ parentRaw: issueRaw, parentId: issueId, title: sub.title, text: sub.text });
		const childId = sanitizeIssueId(childRaw);
		const bodyDir = join(ctx.pipelineDir, "work", root, "issues");
		mkdirSync(bodyDir, { recursive: true });
		if (sub.text) writeFileSync(join(bodyDir, `${childId}.md`), `${sub.text}\n`);
		children.push({ raw: childRaw, id: childId, line: `${childRaw}: ${sub.title}`, title: sub.title, text: sub.text, parent: issueRaw, indent: 2 });
	}
	registerSplit(ctx.pipelineDir, root, issueId, children.map((c) => c.id));
	stderr.write(`master review splits ${issueId} into ${children.length} sub-issues: ${children.map((c) => c.raw).join(", ")}\n`);
	appendFileSync(findingsFile, `--- attempt ${attemptNo} (decision: split) ---\n${findingsToProse(join(work, "gate.json"))}`);
	appendFileSync(exclusionsFile, `--- attempt ${attemptNo} (decision: split into ${children.map((c) => c.raw).join(", ")}) ---\n`);
	// The rejected tree of the parent is not the starting point of a child.
	// A refused stash halts before the first child: it would otherwise review
	// the parent's rejected tree as its own diff.
	if (!stashRejectedTree({ root: ctx.root, workDir: work, preserve: ctx.preserve, message: `pipeline: pre-split ${issueId}-${ctx.runId}`, stderr, protectedPaths: ctx.diffProtectedPaths })) {
		haltAfterFailedStash(ctx, `after splitting ${issueId}`);
	}
	return finishChildren(ctx, { issue, issueId, issueRaw, root, depth, work, children });
}

// The open children of a split parent, as the issue source lists them now,
// with the bodies written at split time.
async function openChildren(ctx, { issueRaw, root }) {
	const list = await guardControl(ctx.controlPaths, ctx.root, "split issue source", () => ctx.issueSource.list());
	return list
		.filter((i) => i.parent === issueRaw)
		.map((i) => ({ ...i, id: sanitizeIssueId(i.raw), text: readChildBody(ctx, root, sanitizeIssueId(i.raw)) }));
}

// Run the children of a split (fresh or resumed), then close the parent
// when the state file shows every child done. A halt stops before the next
// child; a child that did not finish leaves the parent blocked.
async function finishChildren(ctx, { issue, issueId, issueRaw, root, depth, work, children }) {
	const { stderr, stdout } = ctx;
	// --max-runs is a planned stop, not a failed child: the parent keeps its
	// `split` status so the next run resumes at the open children.
	let paused = false;
	for (const child of children) {
		if (ctx.haltReason) break;
		if (ctx.maxRuns !== null && ctx.globalRuns >= ctx.maxRuns) {
			paused = true;
			break;
		}
		stdout.write(`=== ${child.raw} (child of ${issueRaw}) ===\n`);
		if (["skipped", "paused"].includes(await processIssue(ctx, child, { root, depth: depth + 1 }))) paused = true;
	}
	if (ctx.haltReason) {
		stderr.write(`split ${issueId} left open: the run stopped before the parent could be closed\n`);
		return "halted";
	}
	if (allChildrenDone(ctx, root, issueId)) {
		if (ctx.issueSource.kind === "file" && !(await ctx.issueSource.markDone(issueRaw))) throw new Die(`approved issue ${issueRaw} could not be marked done; no commit created`);
		setIssueStatus(ctx.pipelineDir, root, issueId, "done");
		stdout.write(`approved: ${issueId} (all sub-issues done)\n`);
		if (ctx.issueSource.kind !== "file") await ctx.issueSource.markDone(issueRaw);
		if (ctx.commitApproved && ctx.issueRel) {
			commitApproval(ctx, { issueId, issueLine: `${issue.line} (split closed)`, pathsFile: join(work, "none.paths") });
		}
		return "done";
	}
	if (paused) {
		stderr.write(`split ${issueId} left open: --max-runs ${ctx.maxRuns} reached before every sub-issue finished; the next run resumes at the open sub-issues\n`);
		return "paused";
	}
	// An abort is never silent (INV-07), a split parent's included: the
	// children's own blockers say why they stopped, this one says which of
	// them left the parent open.
	let open = "the state file lists no sub-issues";
	try {
		const state = loadState(ctx.pipelineDir, root);
		const ids = state.issues[issueId]?.children ?? [];
		if (ids.length) open = ids.filter((id) => state.issues[id]?.status !== "done").map((id) => `${id} (${state.issues[id]?.status ?? "missing"})`).join(", ");
	} catch (error) {
		open = `the state could not be read (${error.message})`;
	}
	blockIssue({
		pipelineDir: ctx.pipelineDir,
		root,
		issueId,
		reason: `Split into sub-issues, and not every sub-issue finished: ${open}. See their own blocker entries for the reasons.`,
		memoryFile: ctx.memoryFile,
		stderr,
	});
	ctx.failed.push(issueId);
	return "failed";
}
