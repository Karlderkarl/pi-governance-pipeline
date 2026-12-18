# v1.4.0

Adds optional token and runtime budgets, checks the configured model ids before a run spends anything, and closes two gaps in the engine that its own invariants had promised were closed. An existing contract keeps running unchanged, unless it names a model its provider provably does not offer.

### Added

- **Optional token and runtime budgets per tree.** `budgets.max_tokens_per_tree` and `budgets.max_runtime_minutes` limit a root issue together with all its sub-issues. Every model call counts: research, both implementers, each reviewer and reviewer retry, the master. Both are checked before each call; a call that is already running may overshoot, and after it none starts. An exhausted budget ends the issue as the tree budget does. `state budget … --set-tokens <n>` and `--set-runtime <minutes>` raise the limits, `status` and `state budget` show what is used, and `--dry-run` prints the configured limits. Without the keys nothing changes.
- **Unknown token usage is never counted as zero.** With a token budget set, a call without a complete usage report pauses the whole run before the next model call, with the reason on stderr, in `status` and in `MEMORY.md`. It resumes once a human accepts the gap with `state budget … --confirm-usage` or removes the token budget. This includes failed requests, timeouts, calls a killed run had started, and calls made before the budget was set. `doctor` warns in advance about providers that may not report usage.
- **`doctor` and the start of a real run check the model ids.** Each provider (Anthropic, OpenAI, Google, OpenRouter) is asked for its model list once, with a 10 second timeout and no retry. An id that a complete list does not contain fails `doctor` and refuses the run with exit 2, before any model call. Every unclear case only warns, with its reason: no API key in the environment, no list endpoint, a custom endpoint, an alias, an incomplete list, an unreachable provider.
- **`doctor` reads reviewer independence from the model, not from the route.** The vendor comes from the model id by a fixed table, so three Claude models behind OpenRouter, Bedrock and Anthropic are one vendor. An id the table does not know is no evidence of diversity and is named in the warning. `implement_master` is recognised as the model of `implement` under another route's spelling too.

### Changed

- **`budgets.max_attempts_controller` is now `max_attempts_implement`.** The controller role is gone since 1.3.0. The old name still works and warns; a contract that sets both is refused. State files keep their `attempts_controller` counter.
- **`doctor` and a real run now contact the configured providers** for the check above. A key goes only to its own provider, and keys in pi's auth store are not read. `PI_OFFLINE=1` skips the check with a warning; a dry-run never asks.
- With a token budget set, pi runs in its JSON mode, the only one that reports usage. The answers reach the engine as before.
- `state budget` with an unknown flag prints the usage text instead of ignoring the flag.

### Fixed

- **Research ran on an exhausted tree budget.** After a `take_over` or a split on the last allowed run, the research cache was regenerated with a model call for an attempt that could not start. The budget is now checked before research.
- **Governance changed by a reviewer or the master went unnoticed.** The comparison ran after research, the implementer and the gates only, so such an attempt could still be approved. Governance is now compared after the review panel and after the master too; a change is restored and the attempt does not count as approved.

### Documentation

- The skill and the README state that issues from an external source are untrusted input: confirming the source permits using it, it does not make its contents trustworthy.

### Unchanged

- `no_self_review` still keeps self-reviewers, with a warning, when dropping them would leave fewer than `MIN_REVIEWERS`, so a single-model setup still runs.

### Known limits

- Model calls that an extension or a command makes on its own are not visible to the engine and are not counted. A hard kill loses the active time of the step it interrupted.
- Usage reporting through the Claude Code adapter is tested against sample output only.

### Tests

- New end-to-end tests run the engine against scripted model processes for the budget, approval, self-review, resume and governance invariants, for both new budgets, and for the external-source confirmation. Model lists are mocked; no test calls a model or a provider.

# v1.3.3

Makes model diversity a recommendation instead of a requirement. A project with access to one model could not run the pipeline at all; now every multi-model rule warns and the run goes on.

### Changed

- **Escalation to the same model warns instead of refusing.** `implement_master` equal to `implement` (compared without `thinking`) was a contract error; it is now a warning that a different model is recommended.
- **Reviewers on a single vendor warn instead of refusing**, and so does a single mapped `review.*` role. Two vendors remain the recommendation, because one vendor's models tend to share blind spots.
- **An explicit `no_self_review: true` with fewer than two mapped reviewers warns instead of refusing.**
- **`no_self_review` never empties the review panel.** When dropping the reviewers that run on the implementer's model would leave fewer than `MIN_REVIEWERS`, they review anyway: the run warns once per issue, the master is told that independence is not verified for the attempt, and the log records `self-review-kept`. With enough other reviewers left, they are dropped as before. A single model for every role therefore runs and can approve, with `no_self_review` on or off; before, every reviewer was dropped and the issue failed as a configuration error after two attempts.

### Unchanged

- A panel that falls below `MIN_REVIEWERS` because reviewer output cannot be parsed still blocks, and two such attempts in a row still end the issue: that is broken output, not a choice of models.
- Claude Code runs only Anthropic models; a role of another provider routed to it is still refused at start.

### Tests

- The unit tests and the smoke suite check the warnings in place of the former refusals, and two new end-to-end smoke runs take one issue through a single-model setup, with `no_self_review` on and off; both approve.

# v1.3.2

Corrects one fix of 1.3.1 that refused files 1.3.0 read, found by reviewing the 1.3.1 changes on 2026-10-20.

### Fixed

- **A key line in sample output refused a valid contract.** 1.3.1 made any contract key line in an untagged or `~~~` block a contract error, even beside a readable contract: an `AGENTS.md` with an unmarked ```` ```yaml ```` contract and an example block showing `review: approve` stopped running. Such a block now refuses only when it is clearly a contract attempt — marked `pipeline-contract`, or holding two or more distinct contract keys; a single key line beside a readable contract is a warning that names the block. Without any readable YAML contract, a key line in such a block still refuses, as in 1.3.0.
- **The marker scan could fold distinct files together on a file system without inode numbers** (FAT, some network shares); it now keys those by their real path.
- **The hint after `--issue` on a blocked issue names the real path of `governance.mjs`** instead of a package-relative one.

### Documented

- A run halted by a refused stash before a `take_over` does not record the take_over; after the tree is restored, the next run continues on the path the attempt counters show.

# v1.3.1

Closes what two independent reviews of 1.3.0 found on 2026-10-20: a Codex review of the engine and a review of the skill against the code. Every fix has a regression test that fails without it (`tests/unit/review-2026-10-20.test.mjs`).

### Fixed

- **A step that changed governance and an engine control file left governance rewritten.** The control guard around every role and gate restored the state file and stopped the run by throwing, so the governance comparison after the step never ran: an implementer or gate that appended to `AGENTS.md` and touched `.pipeline/state` stopped the run with `AGENTS.md` still changed, and the next run read it as governance. Governance is now compared and restored on that path too, for research, both implementers and every gate, and the error names both changes.
- **A refused stash before a `take_over` escalated anyway.** With `.git/index.lock` held, `implement_master` started on the tree the master had just rejected and the run could approve and commit from it. A refused stash now halts the run with exit 1 before escalation, like a refused stash after a block or before a split.
- **`--issue` naming a blocked issue exited 0.** It was skipped without a model call and reported as success. It now exits 1 and names the `state issue … open` command; a full run still skips old blocks without failing on them.
- **`init` kept a CRLF wrapper and reported success.** The wrapper was recognised with line endings ignored and left as it was, so `./auto-develop.sh --dry-run` — the next step of automate — failed on `bash\r`. A recognised wrapper with CRLF is rewritten to LF with its configuration kept.
- **A `--local` checkout path was a shell expression.** It sat inside `"${PIPELINE_BIN:-…}"`, where a `$` or a backtick in the path expanded. The local wrapper now runs the path as a quoted literal after the `PIPELINE_BIN` override; `init` and `doctor` still recognise a 1.3.0 local wrapper by its pin.
- **A contract block the reader could not take could be replaced by an example.** Fences were found by a regex over the whole text: an unmarked ```` ```yaml ```` example with a contract key above a `~~~` or untagged contract became the routing in silence, and three backticks inside a sentence could open or close a block. Fences are now read line by line; a `pipeline-contract` mark on a block the reader cannot take, or contract keys in such a block, are contract errors. An empty `contract_version:` is refused instead of read as v1.
- **The issue-source command saw `PIPELINE_UNATTENDED`.** It ran with the caller's environment, an inherited value included. It now never receives the variable.
- **Upper-case harness copies escaped the marker scan.** `AGENTS.MD` and `CLAUDE.MD`, which pi loads, are scanned on case-sensitive file systems; a file reached under both spellings is scanned once.
- **The recovery commands ignored `AGENTS_FILE`.** `governance.mjs state` read only `GOVERNANCE_AGENTS` or `AGENTS.md`; it now falls back to `AGENTS_FILE`, the file the run reads.

### Skill

- **Unattended govern on existing governance had two answers.** `SKILL.md` said write, the governance reference said never write. With `PIPELINE_ALLOW_GOVERNANCE_WRITE=1` govern now writes missing files and appends to `MEMORY.md` only, and reports the drift of every other existing file; `/govern` no longer tells the model to ask when nobody can answer.
- **The contract skeleton contradicted its own rule.** It is now tagged `yaml pipeline-contract`, and "add nothing else" names what `contract.md` allows (`thinking` on any role, further gates). The skill says that model ids are not checked before the first role call, and the `.pi` copy step creates the directory.
- **Corrected:** the context-file rule (one file per directory, not one overall), `doctor` checking no trust state, the sizing note's worst case (36: a split may have five sub-issues), the recovery steps' environment (`PIPELINE_ALLOW_DEEP_SPLIT`, `AGENTS_FILE`), the timeout row (a reviewer keeps its partial output), `--yes`, `MIN_REVIEWERS=""`, the `PIPELINE_SHELL` fallback, `PIPELINE_ALLOW_DESTRUCTIVE`, the protected-path and marker lists, the binary entries manifest, the INV-28 summary, quoting a `!command` source, gate-name characters, exit codes, and the missing `version` / `status --json` entries and table-of-contents links.

# v1.3.0

Removes the `controller` role and closes what the independent reviews of that change, of the engine and of the skill found, on 2026-10-19.

### Changed

- **The `controller` role is gone; an attempt is five model calls instead of six.** It ran a weak model that merged the reviewer JSON and proposed a verdict, but the deterministic review gate already merges and deduplicates the findings and applies the severity rule, and `master_review` was told to recheck the controller against the original reviewer JSON anyway. The master now decides on the original reviewer output next to the gate. A `models.controller` entry in an existing contract is reported with a warning that names the reason and then dropped: it routes nothing, a decision marker in it is no contract error, and `governance.mjs model … controller` refuses. The governance-wide marker scan still reads that line, so remove the entry. `max_attempts_controller` and the `attempts_controller` state counter keep their names, so existing contracts and state files stay valid.
- **The master reads the gate in compact form, under its own cap.** Without the controller the gate is the master's only merged summary; it went in pretty-printed and uncapped, repeating every rationale the capped reviewer block had already cut. It now carries verdict, panel and findings by location, title, severity and role under `REVIEWERS_MAX_BYTES`, blockers first and each with its rationale and suggestion clipped to 600 characters — a blocker the capped reviewer block cut off still reaches the master with its reason. `gate.json` on disk is unchanged.
- **Attempts are counted as they ran.** A `take_over` raises the routing counter `attempts_controller` to its ceiling without an attempt, so `status`, the tree-budget blocker and the attempt numbers in prompt names and history headers (`a01`, then `a04`) overstated what ran. A new `implement_runs` counter grows only with implement attempts; `status` shows `implement 1 then taken over`, the next attempt is `a02`, and `state attempts` reports `implement_runs` and `taken_over` beside the unchanged `controller`. `taken_over` is set only when a take_over cut the implement path short. States written by earlier versions have no reconstructable count and show `implement path N`.

### Fixed

- **A reviewer that left the verdict placeholder in lost its findings.** `"verdict":"approve|reject"` marked the whole object as an echo of the schema, so a real critical in it was discarded, a clean retry replaced the review and the issue was approved and committed. An echo is now only the schema with nothing but its placeholder finding; a half-filled schema keeps its findings as evidence and fills no panel seat. The same holds for a finding written as one object where the array belongs: it is kept as evidence instead of being dropped as an echo.
- **`init` accepted any script that named the package version.** A comment such as `# pi-governance-pipeline@1.2.5` was enough for `init` to keep a foreign `auto-develop.sh` and recommend running it as the dry-run. `init` and `doctor` now accept an existing wrapper only when its whole text is one `init` writes.
- **A take_over after a lowered `max_attempts_controller` stopped the run.** Found while reviewing the counters above: the take_over stashed the tree and then wrote a state its own validator refused. The routing counter is now only ever raised. The same holds for the count in memory: on a state from before `implement_runs`, a take_over above the lowered ceiling pulled it back, and the next attempt reused an attempt number and overwrote the archived prompt of the one that ran under it.
- **Issue ids that one filesystem folds together ran into the same state file.** `task` and `TASK` passed the collision check and shared a state file on Windows (`invalid state TASK: root_id`); `.` and `..` resolved to `.pipeline/work` and `.pipeline`. Ids are compared without case and trailing dots on every platform, and ids that are no usable file name are refused before any model call. A split picks its child ids under the same key, so a closed `ONE.1` beside a parent `one` no longer makes the split write a `one.1` that every later run refuses.
- **A split whose sub-issues did not all finish blocked the parent without a word in `MEMORY.md`.** The parent now gets its own blocker naming the open sub-issues and their states (INV-07).
- **`doctor` passed a backlog the runner refused.** A `tasks.md` with open `one` beside closed `ONE` satisfied the existence check and failed the dry-run on the id collision. `doctor` now lists the file source the way the runner does and fails with the runner's reason.
- **A misspelt key inside a role vanished.** `thinkng: high` on a role validated without a word and ran without the level; unknown keys warned everywhere except in role entries (`provider`, `model`, `thinking`), which now warn like every other map.
- **The skill's audit and recovery text had gaps.** The audit checklist did not check that the implementer receives `.pi/APPEND_SYSTEM.md` (pi loads it for a trusted project or under `--approve` only) nor that a file issue source can be listed. The budget advice raised the ceiling but never reopened the blocked issue, which a later run skips, and did not say that the state commands fail while a run holds the lock; both are documented now, with the recovery pinned by a test. Also corrected: the INV-04 row, the state example (`implement_runs`), research being re-run after a `take_over`, the sizing note's worst case (30), and `init --local`.
- **A schema echo exempted everything nested in it.** `"verdict":"approve|reject"` with `findings:[]` and a critical under an `extra` key was dropped whole, and after a clean retry the change was approved and committed; the same exemption let a nested `reject` slip past the master's decision parser. Only the echo's own placeholders are exempt now; any other severity or decision in the object is unprocessed evidence and blocks.
- **A governance path that was a link put its target outside the integrity check.** With `.pi` a junction, a gate could rewrite `.pi/APPEND_SYSTEM.md` and the run committed with the rules changed for good. A link is recorded, never followed, so a run now refuses when a governance link points anywhere the snapshot does not already cover (`CLAUDE.md` linking to `AGENTS.md` is fine) and names the link.
- **Reopening a blocked split parent implemented it again.** `state issue … open` put the parent back into implement with its children ignored; it now returns to `split` and the run resumes at the open sub-issues. The skill's recovery after a tree-budget stop says so.
- **The gate summary in the master prompt could be cut mid-JSON.** Over its byte cap it was sliced at an offset, leaving an unterminated string and losing whatever came after. It now fits by dropping follow-ups first, then clipping a blocker's reason, then the blockers' tail, and says what it left out inside the object.
- **A blocked split parent wrote its `blocked:` line twice, and a stray version in a comment was called a stale pin.** One explanation per blocked issue now. A script that only names the package version in a comment is reported as not a generated wrapper; a stale pin is recognised by the line that runs the package.
- **An unknown role fell through to the implementer isolation** — every tool, and `--approve` once trusted. The engine starts no such role, but the retired `controller` or a typo would have; `isolationOf` now refuses it.

# v1.2.5

Closes what two independent reviews and a full live run found on 2026-09-23: `/govern`, `/automate`, `/pipeline-audit` and a real run of one issue on a throwaway project, through OpenRouter with three reviewer vendors. The run implemented, reviewed, approved and committed the issue on the first attempt; the findings below are what the path there exposed.

### Fixed

- **`init` reported success next to a wrapper it had not written.** A foreign `auto-develop.sh`, or one pinned to another version, produced a note and exit 0 with `next: ./auto-develop.sh --dry-run` — and the automate mode runs exactly that script next, so an arbitrary existing script ran as the "dry-run". Without `--force`, `init` now exits 1 before writing any setup file whenever the existing wrapper is not the one it would generate: foreign, another pin, or a configuration other than the one requested. The skill never runs a wrapper `init` refused.
- **A review panel reached only through OpenRouter was refused as a single provider.** `openrouter/google/…`, `openrouter/openai/…` and `openrouter/anthropic/…` are three vendors' models behind one API; provider diversity now counts the vendor behind an aggregator route. The same model through two routes (`openrouter/google/x`, `google/x`) is one model for `no_self_review`, escalation and every overlap warning. pi still receives the ref exactly as written. Three reviewers of one vendor behind OpenRouter are still refused.
- **The smoke suite broke against the current Pi (0.87.1).** `loadPromptTemplates` returns `{ templates, diagnostics }` since Pi 0.86; the SDK tests assumed a list. They accept both shapes and require empty `diagnostics` where Pi reports them. The skill, the prompts and the extension were unaffected; CI and the release workflow were blocked.
- **The opt-in live check could not pass.** `tests/pi-live.mjs` wrote a hand-built state without `depth` or a root issue, which the validator has refused since the schema tightened; `pipeline_state` answered `invalid state`. The state now comes from the engine's own `initState` and `recordAttempt`.

### Changed

- **The govern mode states its non-negotiable outputs in `SKILL.md` itself**: the contract in `AGENTS.md` in one `yaml pipeline-contract` fence with the v2 fields as `contract.md` defines them, `.pi/APPEND_SYSTEM.md` as a byte copy of `SYSTEM.md` (`cp`), model ids the configured providers offer, and `doctor` run and shown before governance counts as done. In a live run a model that skipped the references wrote the contract into `SOUL.md`, invented `issues.source` and gate formats, and never ran `doctor`; another paraphrased the `.pi` copy.
- **Unattended govern has an explicit signal.** The skill told the model not to ask "under `pi -p`", which a model cannot observe: in a live run it asked its questions, wrote nothing and exited 0. It now checks `PIPELINE_ALLOW_GOVERNANCE_WRITE` — the variable the guard already requires for unattended governance writes. `1` means write, with markers for open decisions; anything else means ask, and write nothing without answers.
- The audit mode reads `audit.md` before its first command and reports every check with evidence; a passing `doctor` is not readiness on its own.
- `doctor` and every run warn while `PIPELINE_GUARD=off` is set. It is often set user-wide for interactive sessions and then silently disables the guard in every implementer a run starts. It stays the operator's choice and is not dropped.
- `doctor` warns when `.pi/APPEND_SYSTEM.md` differs from `SYSTEM.md` (line endings aside): pi loads only the `.pi` copy, and a paraphrase drifts with the next edit.
- The dry-run prints the routing of `controller`, `master_review` and `implement_master`, whose prompts it cannot render because they need the panel's verdicts.
- The contract example uses Pi catalog ids (`claude-sonnet-4-5`, `gemini-2.5-pro`, …) instead of invented ones that generated governance copied, and `contract.md` documents OpenRouter routing. Governance no longer promises a commit convention for pipeline commits, which the engine writes as `pipeline: <id>: <title>`.
- `peerDependencies` for the Pi SDK is `>=0.85.1` instead of `^0.85.0`, which excluded every current Pi. 1.2.4 bounded the range to make SDK breakage visible; that job moves to the smoke suite, which now runs the SDK tests against both the newest Pi and the `peerDependencies` floor.

### Validation

- 181 unit tests on Windows (Node 26.8.2, Git Bash): 177 pass, 4 skip without `PI_TEST_SDK_DIR` and pass with the installed Pi 0.85.1.
- The full smoke suite passed (`smoke OK`), including `tsc --noEmit` against the newest SDK and the SDK tests against Pi 0.87.1 and the floor 0.85.1 (5/5 each). `npm pack --dry-run`: 59 files; `git diff --check` clean.
- `PI_LIVE_MODEL=openrouter/openai/gpt-5-mini:low node tests/pi-live.mjs` passed: packed extension and `pipeline_state`, a reviewer finding the seeded authorization regression, the blocking gate and a rejecting master.
- End to end with 1.2.4 on a throwaway project before the fixes: `/govern`, `/automate`, `/pipeline-audit` and a real run of one issue (research, implementation, three reviewers on Google, DeepSeek and Anthropic models, controller, master, commit) through OpenRouter, under two cents.
- The changed govern mode, live with `openrouter/openai/gpt-5-mini:low` and `PIPELINE_ALLOW_GOVERNANCE_WRITE=1` — the model that failed before: it checked the signal and wrote without asking, put a v2 contract that validates into `AGENTS.md` with OpenRouter routes, made `.pi/APPEND_SYSTEM.md` with `cp`, located the package and ran `doctor`, and left markers for its open decisions. It still skipped the references; the skeleton in `SKILL.md` carried the shape.
- Every code finding has a regression that fails without its fix: `tests/unit/init.test.mjs`, `tests/unit/contract.test.mjs`, `tests/unit/release-125.test.mjs`.
- No live Claude Code run and no macOS or Linux execution is claimed for this release; CI covers Ubuntu 18/22 and Windows 22.

# v1.2.4

### Fixed

- **A reviewer or master could report `critical` and the pipeline approved and committed anyway.** JSON was recovered only from fenced blocks and from the whole answer, and the whole answer is cut from the first `{` to the last `}` — across two objects that never parses. An object written as plain text next to a fenced one was therefore no candidate at all. Reproduced end to end: three reviewers reporting `critical`, a master writing `reject`, exit 0 and a commit. Every `{` is now its own starting point with fresh brace and quote state, so prose carrying an unmatched `{` or `"` cannot hide the object either.
- A `severity` or `decision` key that no parsed object holds is now unaccounted-for evidence: the reviewer loses its panel seat and the master's `approve` or `split` becomes `reject`. What the scanner cannot reach must not release work.
- A reviewer that hit `ROLE_TIMEOUT_SECONDS` lost the findings it had already written — the answer was emptied before the rule "a finding is evidence whatever the exit code" could see it. Reviewers keep their partial output and only lose the panel seat; judges and research still lose theirs, because a truncated verdict is not evidence.
- `git stash` was the one filter-running Git operation outside the integrity guard that already wraps diff capture and approval, so a project clean filter could reset `runs_used` unobserved. The stash, including the copy-out and write-back of governance, now runs inside that guard.
- `models.*.model` and `.provider` were only checked for presence. A nested map routed to `provider/[object Object]` through validation and `doctor`, and failed two attempts later at the first model call. Both must now be non-empty strings on every mapped role, not only on the reviewers.
- An `AGENTS.md` with a prose line `review:` — the section `governance-files.md` asks for — was read as a contract that failed to parse and refused the whole run. Only the `pipeline-contract` marker, or a contract key inside a fence that did not parse, counts as intent now.
- The wrapper's LF pin is verified as git resolves it, for `text` and `eol`, from the project's own `.gitattributes` evaluated alone. `linguist-generated=true` pinned nothing, `text eol=crlf` and `-text` pinned the opposite, `-text eol=lf` normalises nothing, and a rule supplied only by `core.attributesFile` or `.git/info/attributes` does not survive a clone — all four reported success before.
- Truncation of the review diff and the reviewer JSON cuts on a UTF-8 character boundary instead of mid-sequence.
- On a case-insensitive filesystem the stash restored both spellings of a context file (`AGENTS.md` and `AGENTS.MD`), renaming it on disk. The preserved set is deduplicated by real path.

### Changed

- **`--auto-merge` no longer grants implementer trust.** Granting `--approve` / `bypassPermissions` was the flag's only actual effect, which contradicted its own help text ("parsed and confirmed, not implemented") and made a flag named after merging the shortest route to a fully trusted implementer. It is still confirmed at the startup gate as the adaptation point for a real merge step. INV-08 changed with it.
- Reviewer output that cannot be fully processed carries an `unprocessed_review` finding that blocks the attempt and survives a clean retry, because a retry is a different answer and proves nothing about the first. It never enters the implement prompt — it asks the reviewer for well-formed JSON, which no implementation can supply — and two attempts in a row carrying it end the issue as a configuration error instead of spending the tree budget on a formatting problem. The reviewer prompt asks explicitly not to quote JSON out of the diff.
- `peerDependencies` are bounded (`^0.85.0` for the Pi SDK, `^1.3.0` for typebox) instead of `*`, so an SDK change that breaks the guard extension is visible.
- `--tools` is appended last in the Claude Code adapter; it is variadic and previously worked only because it happened to be written last in each branch.
- The finished 1.2.0 refactor plan and the archived review reports are no longer kept. The reproductions two of them carried are live regressions and moved to `tests/fixtures/review-2026-09-08*.repro.mjs`.

### Validation

- 176 tests passed locally on Windows (Node 26.8.1, Git Bash); 4 skip without `PI_TEST_SDK_DIR` and pass with the installed Pi SDK.
- The full smoke suite passed (`smoke OK`), as did `tsc --noEmit` against the real SDK, the guard behaviour test and `git diff --check`.
- Every finding above has a regression that fails without its fix: `tests/unit/review-2026-09-09.test.mjs` and `tests/unit/review-safety.test.mjs`, with `tests/fixtures/mixed-json-stub.mjs`, `prose-hidden-json-stub.mjs`, `quoting-reviewer-stub.mjs` and `unprocessed-review-stub.mjs`. The review-parsing regressions run to the commit decision, not only over the parser — the consequence of losing a finding was a commit, and a parser assertion does not show that.
- `P1.1 never-json run: 17 model calls` is unchanged across every round of this release, so no change moved the abort path for a broken reviewer setup.
- No live evaluation of PRD-to-governance generation, no live Claude Code run, and no macOS or Linux execution is claimed for this release; CI covers Ubuntu 18/22 and Windows 22.

# v1.2.3

### Fixed

- Reviewer findings survive retry selection even when the retry is malformed or discarded. Original and retry evidence reaches the gate and judges without adding a panel seat or inventing a reviewer verdict.
- Git clean filters cannot silently change protected governance, issue data or engine control files during diff capture, including initial and paused-run preflight. Changes are restored and the run stops; an unexpected HEAD change also stops the run.
- Approval stores the regular issue-source file without clean filters, normalizes it to LF and preserves its tracked executable bit. Commits use captured blobs and are published only after the integrity check, with hooks disabled and signing configuration respected. Linked issue sources require a manual commit.
- Changed submodule pointers produce an explicit review pause instead of a blob-reading error. Review and commit the pointer separately before resuming; unchanged restarts spend no additional implementation budget. A binary receipt or larger text cap cannot approve a submodule.
- Multiple marked pipeline-contract blocks are rejected, including empty marked examples. A lone marked block without recognized top-level contract fields also refuses; it cannot hide an unmarked real contract. `doctor` and `init` now pass their supplied environment to contract validation.
- Decision-marker phrases quoted in engine-written blocker and pause history are escaped, preserving readable text without blocking unrelated issues. Genuine open decisions still prevent a real run.
- Unset and empty numeric tuning values retain their silent defaults. Invalid non-empty values emit a warning naming the supplied value and fallback. Unsafe integers are rejected as tuning values too.
- Git-operation snapshots spill protected files above 1 MiB to temporary recovery copies outside the working tree. Large files are hashed in bounded chunks, and corrupted recovery copies are refused.

### Changed

- Approving an issue records its accepted `medium`/`low` findings in `MEMORY.md` as `## Follow-ups — <id> (<date>)`, with decision-marker phrases escaped like every other engine-written history. `gate.json` lives under the gitignored `.pipeline/`, so it was not a place a follow-up survived. The pipeline still creates no tickets and never reads these entries back into a prompt; PRD R6 describes this explicitly.

- Documentation clarifies all three decision markers, setup and HEAD prerequisites, map-form gates, command-source shorthand, run-lock locations and the engine's MEMORY.md exception. The audit checklist now covers review pauses, binary receipts and submodules.
- The existing implementer trust granted by `--auto-merge` alone and Claude Code's differing role isolation are explicit. Branch merging remains unimplemented.
- Skill runtime requirements refer to the installed Pi package's `engines.node` instead of a fixed Pi version. README consistently documents the 512 KiB text-diff default.
- The smoke timeout check measures a hanging role directly; the integration scenario separately checks twelve reviewer timeouts and fail-closed panel handling, without treating total Git and filesystem time as role execution time. A separate 60-second ceiling bounds the complete timeout scenario, allowing margin above the previously observed 36-second Windows run.

### Validation

- 154 tests passed locally on Windows (Node 26.8.1, Git Bash) with the real Pi SDK and no skips, including the lone marked-contract regression, large-file recovery, corrupted recovery-copy rejection and the follow-up recording.
- The full smoke suite passed (`smoke OK`) with a real SDK bootstrap, as did ShellCheck, the Bash syntax check and `git diff --check`. The process-tree probe returned status 124 in about 1.9 seconds with a one-second role limit and a child sleeping for 20 seconds; the complete timeout scenario finished in 23 seconds against its separate 60-second ceiling.
- `npm pack --dry-run`: 59 files, 109.7 kB packed, 334.8 kB unpacked, version 1.2.3.
- The counterexamples of both 1.2.2 reviews run as regressions: `tests/unit/review-fixes.test.mjs` with `tests/fixtures/review-counterexamples.mjs`.
- No live evaluation of PRD-to-governance generation, no live Claude Code run, and no macOS or Linux execution is claimed for this release; CI covers Ubuntu 18/22 and Windows 22.

# v1.2.2

### Fixed

- Failed reviewer/master processes cannot release work. Malformed reviewer arrays never fill a panel seat, and findings from every JSON candidate survive recovery. Deduplication preserves configured blocking membership even for unusual severity partitions.
- Attempts are reserved before model startup, state writes are atomic, and invalid state/schema fails doctor, status and real runs. A per-worktree Git-directory lock excludes competing API/CLI runs and state mutations independently of TEMP/TMPDIR; doctor reports existing locks.
- Split descendants retain their original tree budget at every supported depth. Invocation caps preserve split resumption, and contributor history excludes previous implementers from reviewing retained code across escalation and restart.
- Explicit null and other wrong contract types refuse. Relocated governance stays out of review and approval. Issue operations compare entire IDs and reject ambiguous duplicates. Init reports requested harness/local changes that require --force.
- Governance and control snapshots cover model processes, gates and command issue-source reads, including split resumption. Link-aware restoration preserves existing target data and stops on incomplete recovery. State, Git config, hooks and run locks are protected; approval Git commands disable hooks.
- Approval commits the exact Git-normalized blobs captured for review through an isolated index. Later worktree changes or clean-filter transformations cannot add implementation content to the commit. Unrelated staged entries remain staged; failed commits and refused block/split stashes stop subsequent work.
- Decision markers anywhere in governance prevent a real run; dry-run reports them without model work. Pi non-implementer isolation explicitly suppresses discovered executable resources and custom system-prompt files.

### Added

- Persistent review pauses: truncated or omitted content records a reason in state and MEMORY.md, exits 1 and retains the work. Unchanged restarts check coverage before starting a model. Started implementation attempts remain counted.
- A documented binary-review workflow: a human inspects exact Git blobs and supplies an approved SHA-256 receipt outside the working tree through BINARY_REVIEW_FILE. Hashes identify approved bytes; neither --yes nor --unattended grants binary approval.
- Regression coverage for the original F01–F13 findings and the later F14–F18/G01–G02 counterexamples, using isolated repositories, real Git operations and separate processes.

### Changed

- DIFF_MAX_BYTES defaults to 524288 (512 KiB), up from 65536. Text and binary pause messages name different recovery steps.
- Skill instructions, README, operating instructions and invariant documentation describe the enforced behavior and the boundary between text review and human binary review.
- Release notes are included in the npm package. Installation examples pin 1.2.2.

### Validation

Release validation and the finding-to-test mapping are recorded in
[the 1.2.2 validation report](https://github.com/Karlderkarl/pi-governance-pipeline/blob/v1.2.2/docs/release-1.2.2-validation.md).
The GitHub release workflow runs unit and smoke tests before publishing through
npm Trusted Publishing. Local validation uses Windows, Node 26.8.1 and the real Pi
SDK. No live model run is claimed for this release.

**Full Changelog**: https://github.com/Karlderkarl/pi-governance-pipeline/compare/v1.2.1...v1.2.2

# v1.2.1

A smaller skill context, with the same pipeline engine and safeguards as 1.2.0.

### Changed

- **Lean skill instructions.** Shared workflow rules live in `SKILL.md`; slash prompts select a mode and pass its arguments instead of repeating the rules. The entrypoint shrinks from 68 to 42 lines.
- **Focused project audits.** `/pipeline-audit` uses a short, read-only checklist with `doctor` and `status`. The full invariants remain available for unresolved behavior questions instead of being required reading for every audit.
- **Maintainer documentation stays out of the skill context.** Engine prompt design moves from the skill references to `docs/prompt-builders.md`, which is not included in the npm package. README and install examples reflect the new layout and version.

### Fixed

- The audit checklist distinguishes supported legacy v1 contracts from invalid configuration. A zero exit code from `doctor` is not, by itself, a readiness verdict.
- Prompt-design documentation now matches the implementation: severity values are trimmed and case-folded, retries need a strictly better parse-quality rank without losing severity, and controller/master inputs are distinguished from independent reviewer inputs.
- Pi SDK integration tests skip unsupported Node 22 minors below 22.19 instead of checking the major version alone; a regression pins the supported runtime boundary.

### Added

- Real Pi SDK coverage for discovering all three slash prompts, selecting existing skill modes and preserving explicit, quoted and omitted PRD arguments. The `/automate` regression now loads templates through Pi's own loader.
- Regression coverage for skill-reference links remaining inside the published package and for referenced invariant identifiers existing.

No changes to engine code, guard behavior, model routing, budget accounting, commit scope or role isolation.

### Validation

- Read-only release review with Pi 0.85.1 and `openrouter/openai/gpt-5-mini:high`; the second pass approved the corrected candidate with no findings.
- 87 tests passed locally on Windows, including the real Pi SDK loader/parser checks; no skipped tests. The full smoke suite and ShellCheck passed.
- The packed 1.2.1 artifact passed the live Pi check with `openrouter/openai/gpt-5-mini:low`: extension loading, `pipeline_state`, seeded reviewer finding, deterministic blocking gate and master rejection.
- Package inspection confirmed all three prompts and the audit checklist are included, while maintainer docs stay repository-only.

The Pi release review is static; the live fixture verifies integration, not a complete multi-provider development run. Claude Code remains stub-verified only.

**Full Changelog**: https://github.com/Karlderkarl/pi-governance-pipeline/compare/v1.2.0...v1.2.1
