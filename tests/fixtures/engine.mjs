// engine.mjs — drives the real engine against a scripted model process.
// No network and no model: every role runs a stub that logs who was called
// and then executes the scenario body the test supplies.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPipeline } from "../../lib/loop/run.mjs";
import { CONTRACT, checkedGit, createProject } from "./project.mjs";

// In scope for a scenario body: role, model, n (calls of this role so far,
// this one included), prompt, answer(value), and the fs functions below.
const PRELUDE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
const role = prompt.startsWith("Implement this issue") ? "implement"
  : prompt.startsWith("Gather context") ? "research"
  : prompt.startsWith("Decide this attempt") ? "master_review"
  : (prompt.match(/^You review a diff for one concern only: (\\w+)/) || [, "unknown"])[1];
const at = process.argv.indexOf("--model");
const model = at === -1 ? "default" : process.argv[at + 1];
const log = ".pipeline/calls.jsonl";
appendFileSync(log, JSON.stringify({ role, model }) + "\\n");
const n = readFileSync(log, "utf8").trim().split("\\n").filter((l) => JSON.parse(l).role === role).length;
const reviewer = ["security", "quality", "correctness"].includes(role);
const answer = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
const APPROVE = { role, verdict: "approve", findings: [] };
const edit = () => appendFileSync("work.txt", "change " + n + " by " + model + "\\n");
`;

export const HAPPY = `if (role === "implement") edit();
else if (reviewer) answer(APPROVE);
else if (role === "master_review") answer({ decision: "approve", reasons: ["ok"] });
else answer("notes");
`;

export function scenario(body = HAPPY, { contract = CONTRACT, tasks = "- [ ] one: first issue\n" } = {}) {
	const root = createProject();
	writeFileSync(join(root, "AGENTS.md"), contract);
	writeFileSync(join(root, "tasks.md"), tasks);
	checkedGit(root, ["add", "."]);
	checkedGit(root, ["commit", "-qm", "scenario", "--allow-empty"]);
	setBody(root, body);
	return root;
}

export function setBody(root, body) {
	writeFileSync(join(root, ".git", "stub.mjs"), PRELUDE + body);
}

export const stubEnv = (root, env = {}) => ({ ...process.env, PIPELINE_PI_BIN: join(root, ".git", "stub.mjs"), ...env });

export async function run(root, { flags = {}, env = {}, ...rest } = {}) {
	let output = "";
	const stream = { write(text) { output += text; } };
	const rc = await runPipeline({ root, flags, stdout: stream, stderr: stream, env: stubEnv(root, env), ...rest });
	return { rc, output };
}

export function calls(root) {
	const log = join(root, ".pipeline", "calls.jsonl");
	return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

export const roles = (root) => calls(root).map((c) => c.role);
export const state = (root, id = "one") => JSON.parse(readFileSync(join(root, ".pipeline", "state", `${id}.json`), "utf8"));
export const commits = (root) => Number(checkedGit(root, ["rev-list", "--count", "HEAD"]).trim());
export const withBudgets = (budgets, contract = CONTRACT) => contract.replace("gates: []", `budgets: { ${budgets} }\ngates: []`);
