// metered.mjs — scenarios whose model process reports token usage the way pi's
// JSON mode does: TOKENS[role] per call, or nothing for a role set to null.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HAPPY } from "./engine.mjs";

const facade = fileURLToPath(new URL("../../lib/governance.mjs", import.meta.url));

export const metered = (tokens, body = HAPPY) => `
const TOKENS = ${JSON.stringify(tokens)};
const print = console.log;
const spoken = [];
console.log = (text) => spoken.push(text);
process.on("exit", () => {
  if (!process.argv.includes("json")) return spoken.forEach((text) => print(text));
  const [input, output] = (role in TOKENS ? TOKENS[role] : TOKENS.any) ?? [0, 0];
  const usage = { input, output, totalTokens: input + output };
  print(JSON.stringify({ type: "session", version: 3 }));
  print(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage, content: [{ type: "text", text: spoken.join("\\n") }] } }));
});
${body}`;

// The state CLI as an operator calls it, between runs.
export function budget(root, ...args) {
	const r = spawnSync(process.execPath, [facade, "state", "budget", ".pipeline", "one", ...args], { cwd: root, encoding: "utf8" });
	return { rc: r.status, out: r.stdout, err: r.stderr };
}

export const reopen = (root, id = "one") => spawnSync(process.execPath, [facade, "state", "issue", ".pipeline", "one", id, "open"], { cwd: root, encoding: "utf8" }).status;
