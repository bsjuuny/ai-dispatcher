# Known issues and limitations

## Review and gating

- **Large diffs are not reviewed in full.** The Harness reviewer prompt truncates the diff at 24,000 characters and the file list at 200 entries; the dispatcher reviewer receives a size-capped patch. The result is not blocked because of truncation.
- **Review is not always independent.** With one ready provider the dispatcher reviews its own work (`independentReview: false` is recorded; `safety.autoApply.requireIndependentReview` defaults to `false`). The Harness approves trivial and low-risk tasks without a reviewer.
- **Validation with nothing to run passes** in the dispatcher pipeline. The Harness quality gate, by contrast, fails when no command is configured.
- **Harness `pull_request.protected_paths` is not implemented.** The config accepts it; no code reads it.
- **Withheld changes are lost.** When the auto-apply gate returns `BLOCKED_BY_POLICY` (the default), the worktree and its branch are removed and no patch file is saved.
- **Git hooks run after the review check.** The Harness verifies the staged tree right before committing; a `pre-commit` hook that rewrites files can still change what is committed.

## Agent permissions

- The Harness never sets per-role permission flags, so Herdr-launched agents use your CLI defaults. A reviewer or architect writing files is only prevented by its prompt (the final commit is refused if the integration worktree changed after review).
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

Policy engine, data egress classification, offline mode, restricted tool mode, environment sanitisation, audit hash chaining, signed offline bundles and related hardening were scoped out of the local-model increment and are not implemented.
