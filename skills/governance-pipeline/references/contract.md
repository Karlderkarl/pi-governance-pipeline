# Governance Contract v2

The versioned interface between governance and the pipeline. `govern` writes these fields; the pipeline reads them and never writes. Version 2 adds `contract_version`, `issues` and `gates`, so that everything the loop needs is in governance rather than in the caller's environment. A file without `contract_version` is v1 and keeps every v1 default.

## Contents

- [Reading rules](#reading-rules)
- [Example](#example)
- [models](#models)
- [budgets](#budgets)
- [review](#review)
- [issues](#issues)
- [gates](#gates)
- [Absent-field behaviour](#absent-field-behaviour)
- [Validation](#validation)

## Reading rules

- All fields live in `AGENTS.md`, in a fenced YAML block (` ```yaml ` or ` ```yml `, lower case). Fences are read line by line, as Markdown does: the opening and the closing backticks each stand on a line of their own, so three backticks inside a sentence neither open nor close a block. Mark exactly one as `yaml pipeline-contract`: multiple marked fences are a contract error, even if one is an example. A marked block must contain at least one recognized top-level contract field; empty, comment-only or unrelated example blocks refuse instead of selecting defaults. Without a marked fence, the first YAML fence containing contract keys is used and multiple candidates produce a warning. A `~~~` fence or an unclosed backtick fence is never read.
- A block the reader cannot take is a contract error, never silent defaults and never an unmarked example in its place: a `pipeline-contract` mark on a `~~~` fence, an unclosed fence or an untagged one; without a marked fence, contract key lines inside such a fence when no YAML fence holds contract keys, or two or more distinct contract keys in it even when an unmarked YAML fence elsewhere has some (a single key line beside a readable contract, such as `review: approve` in sample output, only warns); and the word `pipeline-contract` anywhere when no fenced YAML block parsed. A bare `models:` or `review:` line in the prose is *not* a contract attempt — `AGENTS.md` is expected to have a review-rules section — and a file with no contract at all still takes the documented default path. The run and `governance.mjs` exit 2 on a contract error, `init` and `doctor` exit 1.
- The YAML subset: block maps, block sequences, inline maps `{ a: b }`, inline lists `[a, b]`, quoted and plain scalars, booleans, integers, null, `#` comments. Quotes protect commas, colons and `#`, so `run: "eslint --ext .js,.ts src"` survives intact. Block scalars (`|`, `>`), anchors, aliases, tags, nested sequences (`- - x`) and duplicate keys are contract errors that name the construct — a second `implement:` never silently wins.
- Every field is optional in v1. Absence is a documented state, never an error. In v2, `issues.source` and `gates` are required (see below).
- Unknown fields are ignored, not rejected — forward compatibility. They still produce a **warning** that names the key (`models.implement_msater`, `budgets.max_atempts_implement`, …) so a typo cannot vanish into the merged config.
- A value carrying a decision phrase (`USER DECISION REQUIRED`, `NEEDS PRD CLARIFICATION`, or legacy `NEEDS CLARIFICATION`, with or without brackets/quotes) counts as undecided and validation refuses with the field named. Use markers only for open decisions, not as quoted examples in governance.

## Example

The example below is unmarked to keep it distinguishable from an active contract. When generating `AGENTS.md`, mark its single active block as `yaml pipeline-contract`.

```yaml
contract_version: 2

models:
  research:          { provider: openai,    model: gpt-5-mini,        thinking: low }
  implement:         { provider: anthropic, model: claude-sonnet-4-5, thinking: high }
  implement_master:  { provider: google,    model: gemini-2.5-pro,    thinking: high }
  master_review:     { provider: anthropic, model: claude-opus-4-5,   thinking: high }
  review:
    security:        { provider: google,    model: gemini-2.5-flash,  thinking: medium }
    quality:         { provider: openai,    model: gpt-5 }
    correctness:     { provider: anthropic, model: claude-haiku-4-5,  thinking: low }
  constraints:
    no_self_review: true

budgets:
  max_attempts_implement: 3
  max_attempts_master: 3
  max_runs_per_tree: 25
  max_split_depth: 1
  # max_tokens_per_tree: 5000000       # optional; no limit when absent
  # max_runtime_minutes: 240           # optional; no limit when absent

review:
  blocking_severities: [critical, high]
  followup_severities: [medium, low]

issues:
  source: tasks.md                     # a checkbox file, or:
  # source: { command: "gh issue list --label ready --json number,title --jq '.[] | \"\\(.number): \\(.title)\"'", trust: external }

gates:                                 # ordered; every gate must pass before any review
  - { name: lint, run: "npm run lint" }
  - { name: test, run: "npm test" }
  # - { name: complexity, run: "npx eslint --max-complexity 10 src" }
```

The model ids are pi catalog ids; write the ids the project's providers actually offer (`pi --list-models`), never ids copied from this example.

The harness (pi, Claude Code) is **not** a contract field: governance is harness-neutral, and the same file must run on either. See `operations.md`, "Harness selection".

## models

| Role | Purpose | Notes |
|---|---|---|
| `research` | Gathers context before implementation | Cached per issue, not run per attempt; a `take_over` drops the cache and it runs again for the master path; read-only tools |
| `implement` | Writes the code | The main cost driver |
| `implement_master` | Escalated implementation | Should differ from `implement` — a different blind spot is the point (warning, not an error) |
| `master_review` | Final decision | Runs on every attempt; should differ from `implement_master` |
| `review.*` | Independent reviewers | Should span ≥2 vendors (see OpenRouter below; warning, not an error) |
| `constraints.no_self_review` | Drops a reviewer whose model implemented the diff | Default `true`. Enforced over `provider/model` refs at run time; two unmapped roles carry no ref to compare, so map at least two `review.*` roles. Never a knockout: when dropping would leave fewer than `MIN_REVIEWERS`, the self-reviewers review anyway, with a warning and `self-review-kept` in the log |

`provider` and `model` are opaque strings passed through to the harness. `thinking` is optional per role (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and launches as pi's `--model provider/model:thinking`. Identity for `no_self_review` and for `implement` vs `implement_master` is `provider/model` only; a different thinking level is not a different model, and neither is an aggregator route (below). pi clamps a level the model does not expose to the next higher supported level, silently; the log records the level requested. Claude Code ignores the level.

No model sits between the panel and the master: the deterministic review gate merges the findings, and `master_review` reads them next to the original reviewer JSON. A `models.controller` entry from an older contract is reported with a warning and then dropped before validation: it routes nothing, a decision marker in it is no contract error, and `governance.mjs model … controller` refuses instead of printing a model. The governance-wide marker scan still reads that line like any other, so remove the entry.

### OpenRouter and other routes to the same model

With only an OpenRouter key, write the route explicitly: `{ provider: openrouter, model: google/gemini-2.5-flash }`. pi launches exactly that ref. For comparison the engine reads the vendor behind the route: `openrouter/google/gemini-2.5-flash` is Google's model, so a panel of `openrouter/google/…`, `openrouter/openai/…` and `openrouter/anthropic/…` spans three providers, and `openrouter/google/x` and `google/x` are one model for `no_self_review` and escalation. Three reviewers behind OpenRouter from a single vendor still count as a single provider and warn. The vendor is read from the model id by a fixed table (`anthropic/…`, `us.anthropic.…`, `claude-…`), never from the provider and never by a model, so one vendor's models behind Bedrock, Copilot and OpenRouter are one vendor. An id the table does not know is no evidence of diversity: `doctor` warns when the remaining reviewers do not span two vendors. The same table recognises `implement_master` as the model of `implement` under another route's spelling. Prefer the explicit `openrouter` provider over a bare vendor prefix: with no native key pi also resolves `google/gemini-2.5-flash` through OpenRouter, but the same file silently switches to Google directly on a machine that has a Google key.

## budgets

`max_attempts_*` are per issue and start at zero for every child of a split. `max_attempts_implement` counts attempts by `implement`, `max_attempts_master` attempts by `implement_master`. `max_attempts_controller` is the deprecated name of the first one, from the retired controller role: it is still read as the same setting, `doctor` and every run warn about it, and a contract that sets both names is refused. State files keep their `attempts_controller` counter. `max_runs_per_tree` is held at the root and consumed across every descendant; it never resets. `max_split_depth` caps how deep a split may go (default 1; above 1 needs `PIPELINE_ALLOW_DEEP_SPLIT=1`). Every budget field must be an integer: `max_attempts_*` and `max_runs_per_tree` ≥ 1; `max_split_depth` ≥ 0.

`state init` freezes `max_runs_per_tree` into the state file at tree creation. Later edits to `budgets` do not change an existing tree. To raise the ceiling for a tree that stopped on it: `node <package>/lib/governance.mjs state budget .pipeline <root_id> --set <n>`, from the project root, with no run active, and reopen the blocked issues — see "After a tree-budget stop" in `operations.md`.

`max_tokens_per_tree` and `max_runtime_minutes` (integers ≥ 1) are optional and have no default: a missing key means no such limit, an empty or unusable value is an error. They limit the same tree as `max_runs_per_tree`, freeze into the state the same way, and stop the issue the same way; see "Token and runtime budgets" in `operations.md`. Removing the key from the contract switches the limit off, also for an existing tree.

Sizing note: an attempt is five model calls (implement or implement_master, three reviewers, the master), plus one research call per issue and any reviewer retries. A parent may split after any of its attempts, not only the third, into two to five sub-issues. At depth 1, a parent that splits into 4 after 3 attempts reaches `3 + 4 × 6 = 27` implementation runs; one that splits into 5 after 6 reaches `6 + 5 × 6 = 36`. The default of 25 is deliberately below both, so a pathological issue is stopped rather than fully explored.

## review

Any finding at a blocking severity rejects the attempt. Findings at follow-up severities are recorded in the gate JSON, fed back on retry, and appended to `MEMORY.md` when the issue is approved. Severity is normalised with trim + lower-case. A finding whose severity is not `critical`, `high`, `medium`, `low` is **blocking** (`unknown_severity`); a known severity that appears in neither list also blocks (`unlisted_severity`), and the validator refuses such a pair of lists up front. Both lists may be written inline (`[critical, high]`) or as a block sequence.

Approval creates no tickets. It appends the accepted follow-ups to `MEMORY.md` as `## Follow-ups — <id> (<date>)`, because `gate.json` lives under the gitignored `.pipeline/`. Triage them into the project's backlog by hand. This applies to file and command issue sources alike.

## issues

Where open issues come from. Required in v2.

| Form | Meaning |
|---|---|
| `source: tasks.md` | A checkbox file: `- [ ] <id>: <title>` per open issue, `- [x]` when done. Children of a split are indented under their parent (`  - [ ] <id>.1: …`). The pipeline marks issues done and creates children here |
| `source: { command: "…", trust: external }` | A command whose stdout lists `id: title` lines. It cannot create children, so a split becomes a reject. `trust: external` (the default for commands) makes a real run ask for confirmation, because the issue text is foreign input to every prompt; `trust: internal` skips that |
| `source: "!command"` | Command shorthand, also accepted inside the contract. Quote it: an unquoted `!gh …` reads as a YAML tag and is a contract error. Always external; the same startup confirmation applies. Use the map form to declare internal trust |

`ISSUE_SOURCE` in the environment (a file, or `!command`) overrides the contract for one run.

## gates

The deterministic checks that run after every implementation and before any model-based review, in order. Required in v2: list them, or write `gates: []` to run without one on purpose (a warning at every start). A gate is `{ name, run }`; `name` is a short identifier of letters, digits, `_`, `.` and `-` that labels the log and the feedback block, `run` a shell command. A failing gate feeds its output back into the next implement prompt and costs the attempt without spending a review cycle. Fold clean-code checks (complexity, duplication) in as further gates; there is no separate slot. `LINT_CMD` / `TEST_CMD` in the environment replace the list for one run.

The shorthand `gates: { lint: "npm run lint", test: "npm test" }` is also accepted and normalized to the ordered list of `{ name, run }` entries. Generate the list form for consistency; do not reject an existing valid map during an audit.

## Absent-field behaviour

| Absent | Behaviour |
|---|---|
| `contract_version` | The file is v1 |
| whole `models:` block | Every role runs the default model; warned at start |
| a single role under `models:` | That role falls back to the default model |
| `thinking` on a role | The harness resolves the level from its own settings |
| `review:` sub-map under `models:` | All reviewers run the default model; `no_self_review` cannot fire — warning, also when `no_self_review: true` is written explicitly |
| `constraints.no_self_review` | Treated as `true` |
| whole `budgets:` block, or a field | Defaults above; no token or runtime limit |
| `review:` gating block | Defaults above |
| `issues` | v1: `tasks.md`, or `ISSUE_SOURCE`. v2: contract error |
| `gates` | v1: `LINT_CMD` / `TEST_CMD`, or no gate with a warning. v2: contract error |

A v1 file with none of these blocks runs exactly as before: absence degrades loudly instead of refusing. Model diversity, `no_self_review` included, is a recommendation: a configuration that cannot honour it warns and still runs.

## Validation

Validation runs in `init`, `doctor`, at the start of every run, and in the `governance.mjs config` and `state` facades (exit 2). It refuses:

- `contract_version` other than 1 or 2, an empty one included (only a missing key means v1)
- a decision marker in any field
- a known field with the wrong type: a role that is a scalar instead of `{ provider, model }`, `models`, `models.review`, `budgets` or `review` that is not a map, `no_self_review` that is not an unquoted `true` / `false`. Explicit `null` and empty YAML values in these fields are errors; only a missing key receives the default.
- a mapped role without `model` (`implement: { provider: a }` would otherwise run the default model in silence); a `model` or `provider` that is not a non-empty string (a nested map or an unquoted number would otherwise route to `provider/[object Object]`)
- a mapped `review.*` role without `provider`
- severity lists that do not together cover `critical`, `high`, `medium`, `low`; an unknown severity; a list that is not a list
- `max_runs_per_tree` below `max_attempts_implement + max_attempts_master`; `max_attempts_implement` together with its deprecated name `max_attempts_controller`; a budget field that is not an integer in range; `max_split_depth` above 1 without `PIPELINE_ALLOW_DEEP_SPLIT=1`
- a `thinking` value that is not one of pi's levels
- v2 without `issues.source` or without `gates`; `gates` entries without a valid `name` or `run`, or with a duplicate `name`; an `issues.source` that is neither a path nor a `{ command }` map, or a `trust` other than `external` / `internal`
- a block the reader cannot take, as listed under Reading rules

Whether a model id exists is not part of validation, which stays offline: `doctor` and the start of a real run ask the providers, see "Model ids" in `operations.md`.

Contract validation sees only the YAML block. A marker in the prose of `AGENTS.md`, in `SOUL.md`, `MEMORY.md` or a harness copy is caught separately: `doctor` reports it as FAIL with file and line, a real run refuses to start, a dry-run notes it.

It warns (never refuses) on `implement_master` identical to `implement` (compared without `thinking`), on exactly one vendor across mapped `review.*` roles (the vendor behind an `openrouter/<vendor>/<model>` route), on exactly one mapped `review.*` role, on an explicit `constraints.no_self_review: true` with fewer than two mapped `review.*` roles — several models and vendors are a recommendation, not a requirement; a single model for every role runs — on the deprecated `budgets.max_attempts_controller`, on unknown keys at every map, on `master_review` equal to `implement_master`, on a `review.*` model equal to an implementer under `no_self_review`, on a panel that would shrink below two reviewers on either implementation path, on overlapping severity lists (blocking wins), on a `models:` block that maps no role, on an `issues.source` path outside the repository (it would not be committed with approved work), and on `gates: []`.
