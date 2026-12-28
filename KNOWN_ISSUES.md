# Known issues and limitations

## Review and gating

- **Large diffs cost more reviewer calls, or stop.** Both reviewers see the whole patch in parts. The Harness part size is about 5-13 KB (the Herdr prompt limit is 16 KiB) and every part counts against `budget.claude.max_calls` (default 3, shared with the architect and specialist), so a diff of a few tens of KB needs a higher limit; otherwise the task is `BUDGET_BLOCKED` with `REVIEW_INCOMPLETE`. The dispatcher uses about 200 KB parts, up to `review.maxDiffParts` (default 5), and reports `FAILED_REVIEW` beyond that. Parts are judged separately, so problems that span parts can be missed. Binary content is named but not reviewed. A local reviewer model may still truncate a part to its own context window.
- **Review is not always independent, and not always run.** With one ready provider the dispatcher reviews its own work (`independentReview: false` is recorded; `safety.autoApply.requireIndependentReview` defaults to `false`). The Harness skips the reviewer for trivial and low-risk tasks to save calls and records the verdict as `SKIPPED`; the final gate can still pass such a task on its quality checks alone. When such a change touches authentication, permission, payment or secret code, only a warning is recorded unless `review.force_on_sensitive_change: enforce` is set.
- **A dispatcher run with no check command is not verified.** It is reported as `NOT VERIFIED` with at most `SUCCESS_WITH_WARNING` (exit code 0) and is never auto-applied. Without workspace isolation the unverified change is already in your working tree.
- **`pull_request.protected_paths` is checked at commit time.** Agents can still edit those files inside their worktree, and a commit an agent makes by itself is only caught by the final check before delivery. Patterns are anchored at the repository root.
- **Withheld changes are lost.** When the auto-apply gate returns `BLOCKED_BY_POLICY` (the default), the worktree and its branch are removed and no patch file is saved.
- **Git hooks run after the review check.** The Harness verifies the staged tree right before committing; a `pre-commit` hook that rewrites files can still change what is committed.

## Agent permissions

- Harness agents get role flags (`--permission-mode plan` for Claude, `-a never -s workspace-write` for Codex), not verified against a live run. Plan mode may stop an agent on its plan approval (`AGENT_BLOCKED`); `agentPermissions: cli-default` restores the old behaviour.
- No deny list for `git push` or `gh` is passed to agents, and Codex network access follows your Codex settings.
- An agent already running under the same name is reused with the flags it was started with.
- Read-only for `ask`/`analyze`/`review` is enforced by the underlying CLI's mode (Codex `-s read-only`, Claude Code plan mode). Plan mode may shape Claude's answers as plans; this has not been checked against a live run.

## Not verified live

- Claude Code and Codex end-to-end runs with the current code. Codex's success-path JSONL events were never captured, so their schema is deliberately loose; the final text is read from `--output-last-message`.
- llama.cpp and OpenAI-compatible runtimes (mocked tests only). Ollama generation tests are opt-in (`AI_DISPATCHER_LIVE_LOCAL_GENERATION`, `AI_DISPATCHER_LIVE_LOCAL_CODING`).
- GitHub push/PR/CI/merge, Herdr, Jev, the portable kit on an offline machine, and Linux.

## Runtime

- Circuit breaker and repository lock are in memory, per process.
- Project memory is read into every task's context but nothing writes it yet; there is no vector search.
- The pino application log is only minimally wired; the SQLite audit trail and failure artifacts are the complete records.
- `ProviderHealth.reachable` is derived from `authenticated`, not from a network probe.
- `node:sqlite` is an experimental Node API (isolated in `src/history/`).
- `--dry-run` still needs a ready provider. Use `pnpm demo` to see the flow without one.
- Harness token and cost telemetry is always `UNAVAILABLE`; only call-count limits work. The dispatcher records cost only when Claude's output includes it.

## Packaging and dependencies

- Without Visual Studio C++ Build Tools on Windows, `@vscode/windows-process-tree` is left out of the bundle (and out of a portable kit); `taskkill` remains.
- `pnpm-workspace.yaml` overrides `vite` and `esbuild` (build/test tooling) to patched versions; `tsup` 8 declares an older `esbuild` range. `pnpm audit` reported no known advisories on 2026-12-10.
- CLI command-layer files (`src/cli/commands/*`, `src/cli/bootstrap.ts`) have no automated tests.
- Local autonomous coding quality depends on the model.

## Deferred by design

Policy engine, data egress classification, offline mode, restricted tool mode, container isolation for check commands, audit hash chaining, signed offline bundles and related hardening were scoped out of the local-model increment and are not implemented.
