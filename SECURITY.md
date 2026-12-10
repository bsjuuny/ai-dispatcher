# Security

## Reporting

There is no dedicated security contact or response-time commitment; this is a personal pre-release project. If the repository's Security tab offers "Report a vulnerability", use it. Otherwise open an issue asking for a private channel, without exploit details or secrets.

## Trust model: read before running

This tool runs AI agents and your project's commands **on your machine with your permissions**. It is not a sandbox.

- **Only run it on repositories you trust.** `.ai-dispatcher.yml` and `harness.config.yaml` inside the target repository decide which commands are executed.
- **Quality and validation commands execute AI-written code** with your full environment, including any secrets in environment variables.
- **Prompt injection is possible.** Only `--context-file`/`--context-stdin` content is wrapped as untrusted. Attachments, diffs, review comments and project memory reach agents without that boundary.
- **Cloud providers receive your task text and code context.** If a Jev API key is configured, task text is also sent to that third-party service.
- **The dashboard** binds to `127.0.0.1` and checks Host and CSRF on changes, but reads are unauthenticated and settings can change quality commands. Other local processes should be considered able to use it.
- **Resume data** is encrypted with a key stored in the same project (`.ai-harness/resume.key`); it protects against casual disclosure, not against someone with access to that folder.
- Secret redaction in logs is pattern based and does not cover every key format.

## What is enforced

- Processes are spawned from one module with `shell: false`; user text goes through stdin (ESLint rule and tests).
- Local-model HTTP is restricted to loopback hosts.
- `fix`/`implement` and the Harness work in git worktrees; auto-apply is off by default.
- `ask`/`analyze`/`review` request read-only mode from the provider CLI.
- The Harness refuses test deletion, newly skipped tests, commits that touch `pull_request.protected_paths`, and committing content that changed after review.
- A review that could not see all changed text is reported as incomplete, and a run with no check command is never auto-applied.

Other gaps are listed in [KNOWN_ISSUES.md](KNOWN_ISSUES.md).
