# Security

## Reporting

There is no dedicated security contact or response-time commitment; this is a personal pre-release project. If the repository's Security tab offers "Report a vulnerability", use it. Otherwise open an issue asking for a private channel, without exploit details or secrets.

## Trust model: read before running

This tool runs AI agents and your project's commands **on your machine with your permissions**. It is not a sandbox.

- **Only run it on repositories you trust.** `.ai-dispatcher.yml`, `harness.config.yaml` and package scripts inside the target repository decide which commands are executed. They run only after you approve that content (`ai-dispatcher approve`, `harness approve`): command lines, package scripts, lock files and tool settings files, checked again immediately before each command. Test sources and helpers, and what an approved command does once it runs, are not covered. To approve what a Harness worktree defines, add `--from <worktree>`.
- **Quality and validation commands execute AI-written code** on your machine. They receive only a short list of environment variables (add names with `commandEnv`), but can still read your files and use the network.
- **Prompt injection is possible.** Attachments, diffs, review comments, other agents' output and project memory are marked as data, which is wording and not enforcement. Files an agent reads by itself are not marked.
- **Cloud providers receive your task text and code context.** If a Jev API key is configured, task text is also sent to that third-party service. Pattern-based masking of secrets and personal data is applied to prompts this tool sends; files an agent reads by itself are not filtered.
- **The dashboard** binds to `127.0.0.1` and requires the one-time access link printed at start. A process that can read that console or your browser session can still use it.
- **Resume data** is encrypted with a key stored in the same project (`.ai-harness/resume.key`); it protects against casual disclosure, not against someone with access to that folder.
- Secret redaction in logs is pattern based and does not cover every key format.

## User settings

`~/.ai-dispatcher/user.json` (or `AI_DISPATCHER_HOME`) is the only place that widens what a repository may do. Every key is optional.

```json
{
  "jev": { "allowedEndpointOrigins": [], "allowedKeyEnvs": [] },
  "commandEnv": [],
  "agentPermissions": "restricted",
  "maskPersonalData": true,
  "retentionDays": 30
}
```

By default the Jev key goes only to `jevai.org` and is read only from `TYPESAFE_API_KEY`. `retentionDays` has no default: nothing is deleted unless you set it or run `ai-dispatcher prune --days <n> --apply`.

## What is enforced

- Processes are spawned from one module with `shell: false`; user text goes through stdin (ESLint rule and tests).
- Local-model HTTP is restricted to loopback hosts.
- `fix`/`implement` and the Harness work in git worktrees; auto-apply is off by default.
- `ask`/`analyze`/`review` request read-only mode from the provider CLI.
- When a Harness change touches authentication, permission, payment, security or secret files or lines and routing asked for no reviewer, the default is a warning only: **no reviewer sees it**. Set `review.force_on_sensitive_change: enforce` in `harness.config.yaml` to call one (`off` silences the warning).
- Harness Claude agents start in plan mode and Codex agents with `-a never -s workspace-write`.
- The Harness refuses test deletion, newly skipped tests, commits that touch `pull_request.protected_paths`, and committing content that changed after review.
- A review that could not see all changed text is reported as incomplete, and a run with no check command is never auto-applied.

Other gaps are listed in [KNOWN_ISSUES.md](KNOWN_ISSUES.md).
