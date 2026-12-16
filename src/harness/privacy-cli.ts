import type { Command } from 'commander';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runProcess } from '../process/process-runner.js';
import { PrivacyGate, type RefUpdate } from './privacy-gate.js';
import { formatFinding, privacyFailure, type PrivacyReport } from './privacy-policy.js';
import { isDispatcherError } from '../models/error.js';

export function parseUpdates(input: string): RefUpdate[] {
  return input.split(/\r?\n/).filter(Boolean).map(line => {
    const fields = line.split(' ');
    if (fields.length !== 4 || fields.some(field => !field)) throw privacyFailure('Invalid pre-push input.');
    return { local: fields[0]!, tip: fields[1]!, remote: fields[2]!, old: fields[3]! };
  });
}

function show(report: PrivacyReport, json: boolean) {
  if (json) process.stdout.write(JSON.stringify(report) + '\n');
  else {
    const output = report.status === 'PASS' ? process.stdout : process.stderr;
    output.write('Privacy ' + report.status + ' | AI=' + report.contextReview + ' files=' + report.files + ' commits=' + report.commits + '\n');
    output.write('AI parts=' + report.reviewedParts + '/' + report.totalParts + ' omitted=' + report.omittedFindings + '\n');
    if (report.reviewId) output.write('Direct AI review required. reviewId=' + report.reviewId + '\n');
    for (const f of report.findings) output.write(formatFinding(f) + '\n');
  }
  if (report.status === 'AWAITING_REVIEW') process.exitCode = 2;
  else if (report.status !== 'PASS' || report.contextReview !== 'PASS') process.exitCode = 1;
}

export async function installPrivacyHooks(cwd: string, entry: string) {
  const git = (args: string[]) => runProcess({ file: 'git', args, cwd, timeoutMs: 10_000 });
  const custom = await git(['config', '--get', 'core.hooksPath']);
  if (custom.exitCode !== 1 || custom.timedOut) throw privacyFailure('Custom hooks path or Git error. Hooks unchanged.');
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.exitCode !== 0 || common.timedOut || !common.stdout.trim()) throw privacyFailure('Cannot locate Git hooks.');
  const dir = join(common.stdout.trimEnd(), 'hooks');
  const commands = {
    'pre-commit': 'staged',
    'pre-merge-commit': 'staged',
    'commit-msg': 'commit-msg -- "$1"',
    'pre-push': 'pre-push -- "$2"',
  };
  const quote = (path: string) => "'" + path.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
  const script = '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(resolve(entry)) + ' privacy ';
  if (!entry.endsWith('.js') || !existsSync(entry)) throw privacyFailure('Use the built harness CLI to install hooks.');
  if (Object.keys(commands).some(name => existsSync(join(dir, name)))) throw privacyFailure('Existing Git hook detected. Hooks unchanged.');
  mkdirSync(dir, { recursive: true });
  for (const [name, command] of Object.entries(commands)) {
    writeFileSync(join(dir, name), script + command + '\n', { flag: 'wx', mode: 0o755 });
  }
}

export function registerPrivacy(program: Command) {
  const privacy = program.command('privacy').description('Check staged changes and outgoing commits locally');
  for (const action of ['staged', 'outgoing', 'commit-msg', 'pull-request', 'pre-push', 'install-hooks'] as const) {
    const cmd = privacy.command(action).option('--project <path>', 'Project root', '.').option('--json');
    if (action !== 'install-hooks' && action !== 'pre-push') {
      cmd.option('--for-agent', 'Prepare direct agent review without model calls. Pending review returns exit code 2.');
    }
    if (action === 'commit-msg' || action === 'pull-request') cmd.argument('<file>');
    if (action === 'pre-push') cmd.argument('<destination>');
    cmd.action(async () => {
      const { project, json, forAgent } = cmd.opts<{ project: string; json?: boolean; forAgent?: boolean }>();
      const cwd = resolve(project);
      const gate = new PrivacyGate(cwd, runProcess, forAgent ? 'agent' : 'local');
      try {
        if (action === 'install-hooks') {
          await installPrivacyHooks(cwd, process.argv[1]!);
          process.stdout.write('Privacy hooks installed.\n');
          return;
        }
        if (action === 'outgoing') {
          show((await gate.checkOrigin()).report, !!json);
        } else if (action === 'pre-push') {
          let input = '';
          process.stdin.setEncoding('utf8');
          for await (const chunk of process.stdin) input += chunk;
          show(await gate.outgoing(parseUpdates(input), cmd.args[0]!), !!json);
        } else if (action === 'staged') {
          show(await gate.staged(), !!json);
        } else {
          const file = resolve(cwd, cmd.args[0]!);
          const message = readFileSync(file, 'utf8');
          if (!message.trim() || /[\0\uFFFD]/.test(message)) throw privacyFailure('Expected a nonempty UTF-8 text file.');
          const report = action === 'commit-msg' ? await gate.staged(message) : await gate.message(message);
          if (report.status !== 'BLOCKED' && readFileSync(file, 'utf8') !== message) {
            throw privacyFailure('Message changed during AI review. Check again.');
          }
          show(report, !!json);
        }
      } catch (cause) {
        if (isDispatcherError(cause) && cause.code === 'PRIVACY_BLOCKED') throw cause;
        throw privacyFailure('Privacy operation failed. Check local Git settings and files.');
      }
    });
  }
}
