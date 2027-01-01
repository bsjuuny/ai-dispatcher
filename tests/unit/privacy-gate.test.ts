import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrivacyGate } from '../../src/harness/privacy-gate.js';
import { installPrivacyHooks, parseUpdates } from '../../src/harness/privacy-cli.js';
import { GitHubManager } from '../../src/harness/github-manager.js';
import { HarnessGitManager } from '../../src/harness/git-manager.js';
import { PrivacyScan, requirePrivacyPass } from '../../src/harness/privacy-policy.js';
import { localFetch } from '../../src/providers/local/local-http-client.js';
import { fixtureResponse, mockPrivacyReviewer, reply } from './privacy-fixture.js';

mockPrivacyReviewer();

// 개발 PC의 전역·시스템 Git 설정(core.hooksPath, init.templateDir, 서명)이 임시 저장소에 섞이지 않게 한다.
// 전역 훅 경로가 있으면 훅 설치가 그 이유로 먼저 거절되어, 기존 훅을 지키는 검사까지 가지 못한다.
const gitHome = mkdtempSync(join(tmpdir(), 'dispatcher-gitconfig-'));
const emptyGitConfig = join(gitHome, 'config');
writeFileSync(emptyGitConfig, '');
beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', emptyGitConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});
afterAll(() => rmSync(gitHome, { recursive: true, force: true }));

const roots: string[] = [];
const contact = ['fake', 'company.example'].join('@');
const marker = 'Sample' + 'Client';
const branch = 'ai/TASK-123/integration';
const zero = '0'.repeat(40);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dispatcher-privacy-'));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const write = (name: string, content: string) => writeFileSync(join(root, name), content);
  git('init', '-b', branch);
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Fixture');
  write('base.txt', 'safe');
  git('add', 'base.txt');
  git('commit', '-m', 'initial');
  const base = git('rev-parse', 'HEAD');
  const update = (old = base) => ({
    local: branch,
    remote: 'refs/heads/' + branch,
    tip: git('rev-parse', 'HEAD'),
    old,
  });
  return { root, git, write, base, update, gate: new PrivacyGate(root) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('checks the index instead of the working file and masks text, paths and local identifiers', async () => {
  const { gate, git, write } = fixture();
  write('.git/dispatcher-privacy.json', JSON.stringify({ blockedTerms: [marker] }));
  const path = marker + ' 한글.txt';
  write(path, 'first\n' + contact + '\n' + 'ghp_' + 'x'.repeat(32));
  git('add', path);
  write(path, 'safe');
  const result = await gate.staged('fix: ' + marker.toLowerCase());
  expect(result.status).toBe('BLOCKED');
  expect(result.findings.map((f) => f.category)).toEqual(
    expect.arrayContaining(['email', 'credential', 'local-identifier']),
  );
  expect(result.findings.some((f) => f.location.endsWith(':2'))).toBe(true);
  for (const value of [marker, contact, 'ghp_', path])
    expect(JSON.stringify(result)).not.toContain(value);
  expect(() => requirePrivacyPass(result)).toThrow(/Privacy check blocked/);
});

it('distinguishes work metadata from contact data and fails closed on invalid local settings', async () => {
  const { gate, git, write } = fixture();
  git('config', 'user.email', contact);
  expect((await gate.staged()).status).toBe('BLOCKED');
  write(
    '.git/dispatcher-privacy.json',
    JSON.stringify({ profile: 'work', workEmailDomains: ['company.example'] }),
  );
  expect((await gate.staged()).status).toBe('PASS');
  expect((await gate.staged('notes ' + contact)).status).toBe('BLOCKED');
  write('.git/dispatcher-privacy.json', 'invalid ' + contact);
  await expect(gate.staged()).rejects.toMatchObject({ code: 'PRIVACY_BLOCKED', retryable: false });
});

it('blocks commits in both native harness paths', async () => {
  const { root, git, write, base } = fixture();
  write('debug.log', 'temporary');
  await expect(
    new HarnessGitManager(root, root).commitSubtask(
      {
        taskId: 'TASK-123',
        subtaskId: 'T1',
        path: root,
        branch,
      },
      'fix',
    ),
  ).rejects.toMatchObject({ code: 'PRIVACY_BLOCKED' });
  await expect(new GitHubManager(root).commitIntegration('TASK-123', 'fix')).rejects.toMatchObject({
    code: 'PRIVACY_BLOCKED',
  });
  expect(git('rev-parse', 'HEAD')).toBe(base);
});

it('finds a deleted intermediate blob and message even when the final tree is clean', async () => {
  const { root, git, write, gate, update } = fixture();
  write('transient.txt', contact);
  git('add', 'transient.txt');
  git('commit', '-m', 'contact ' + contact);
  const bad = git('rev-parse', 'HEAD');
  git('rm', 'transient.txt');
  git('commit', '-m', 'remove');
  const report = await gate.outgoing([update()]);
  expect(report).toMatchObject({ commits: 2, status: 'BLOCKED', files: 1 });
  expect(report.findings.some((f) => f.location.startsWith(bad.slice(0, 12) + '/path#'))).toBe(
    true,
  );
  expect(report.findings.some((f) => f.location.includes('/message'))).toBe(true);
  expect(await gate.outgoing([update(bad)])).toMatchObject({ commits: 1, status: 'PASS' });
  expect(await gate.outgoing([update(zero)])).toMatchObject({ commits: 3, status: 'BLOCKED' });
  const target = join(root, 'target.git');
  git('init', '--bare', target);
  git('remote', 'add', 'origin', target);
  await expect(new GitHubManager(root).pushIntegration('TASK-123')).rejects.toMatchObject({
    code: 'PRIVACY_BLOCKED',
  });
  expect(git('--git-dir=' + target, 'for-each-ref')).toBe('');
});

it('checks a new destination against advertised commits, all hook records and branch names', async () => {
  const { root, git, write, gate, update, base } = fixture();
  const target = join(root, 'remote.git');
  git('clone', '--bare', '--local', '.', target);
  write('base.txt', 'clean');
  git('commit', '-am', 'clean');
  const record = update(zero);
  const refs = parseUpdates(
    [branch, record.tip, record.remote, zero].join(' ') +
      '\n(delete) ' +
      zero +
      ' refs/heads/old ' +
      base +
      '\n',
  );
  expect(await gate.outgoing(refs, target)).toMatchObject({ commits: 1, files: 1, status: 'PASS' });
  expect((await gate.outgoing([{ ...record, remote: 'refs/heads/' + contact }])).status).toBe(
    'BLOCKED',
  );
  expect(() => parseUpdates('invalid')).toThrow();
  write('.git/dispatcher-privacy.json', JSON.stringify({ pushTargets: ['other'] }));
  expect((await gate.outgoing(refs, target)).findings[0]?.category).toBe('unexpected-remote');
});

it('requires review for non-text data and rejects a failed scanner without exposing Git errors', async () => {
  const { root, git, write, gate } = fixture();
  write('capture.dat', 'a\0b');
  git('add', 'capture.dat');
  expect((await gate.staged()).findings[0]).toMatchObject({
    level: 'REVIEW',
    category: 'binary-or-lfs',
  });
  const execute = vi.fn().mockRejectedValue(new Error(contact));
  await expect(new PrivacyGate(root, execute).staged()).rejects.toThrow(
    'Privacy check incomplete: Git read failed.',
  );
});

it('checks the merge result and author even when neither parent introduces a finding', async () => {
  const { git, write, gate, update } = fixture();
  git('switch', '-c', 'feature');
  write('feature.txt', 'feature');
  git('add', 'feature.txt');
  git('commit', '-m', 'safe feature');
  git('switch', branch);
  git('merge', '--no-ff', '--no-commit', 'feature');
  write('merged.txt', contact);
  git('add', 'merged.txt');
  git('-c', 'user.email=' + contact, 'commit', '-m', 'merge');
  const report = await gate.outgoing([update()]);
  expect(report.commits).toBe(2);
  expect(report.findings.map((f) => f.category)).toEqual(
    expect.arrayContaining(['email', 'git-email']),
  );
});

it('stops PR creation before calling the hosting service and rejects unexpected or incomplete history', async () => {
  const { root, gate, git, update } = fixture();
  const manager = new GitHubManager(root);
  const auth = vi
    .spyOn(manager, 'assertAuthenticated')
    .mockRejectedValue(new Error('unexpected call'));
  await expect(
    manager.createPullRequest({
      taskId: 'TASK-123',
      branch,
      baseBranch: 'main',
      title: 'Feature',
      body: contact,
    }),
  ).rejects.toMatchObject({ code: 'PRIVACY_BLOCKED' });
  expect(auth).not.toHaveBeenCalled();
  await expect(gate.checkOrigin(branch, 'f'.repeat(40))).rejects.toMatchObject({
    code: 'PRIVACY_BLOCKED',
  });
  await expect(gate.outgoing([update('f'.repeat(40))])).rejects.toMatchObject({
    code: 'PRIVACY_BLOCKED',
  });
  expect(git('status', '--porcelain')).toBe('');
});

it('identifies session records, phone numbers, credentials and private paths', () => {
  const scan = new PrivacyScan({
    profile: 'personal',
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  });
  scan.text(
    [
      'session_id=' + 'z'.repeat(18),
      ['010', '0000', '0000'].join('-'),
      'API_KEY=' + 's'.repeat(16),
      '/home/' + 'fixture/test',
    ].join('\n'),
    'index',
  );
  expect(scan.report.findings.map((f) => f.category)).toEqual([
    'session',
    'phone',
    'credential',
    'local-path',
  ]);
});

it('reports a home directory only where the path starts', () => {
  const policy = {
    profile: 'personal' as const,
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  };
  const home = '/home/';
  const users = '/Users/';
  const clean = new PrivacyScan(policy);
  clean.text(
    [
      "import Hero from '@/components" + home + "Hero';",
      "import Index from './pages" + home + "index';",
      "import Card from '../views" + home + "Card';",
      'src/app' + home + 'page.tsx',
      'https://example.test/docs' + home + 'guide',
      '~' + home + 'notes.md',
      'web/admin' + users + 'list.tsx',
    ].join('\n'),
    'file',
  );
  expect(clean.report.findings).toEqual([]);
  const paths = [
    home + 'fixture/project',
    'cwd="' + home + 'fixture/project"',
    'cwd=' + home + 'fixture',
    'host:' + home + 'fixture/app',
    'file://' + home + 'fixture/app',
    'open(' + users + 'fixture/dev)',
    'C:' + '\\Users\\fixture\\dev',
    'D:/' + 'workspace/status',
  ];
  const scan = new PrivacyScan(policy);
  scan.text(paths.join('\n'), 'file');
  expect(scan.report.findings.map((f) => [f.category, f.level])).toEqual(
    paths.map(() => ['local-path', 'REVIEW']),
  );
});

it('does not read a dotenv file name as an internal host', () => {
  const policy = {
    profile: 'personal' as const,
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  };
  const dotenv = '.' + 'env';
  const local = '.' + 'local';
  const clean = new PrivacyScan(policy);
  clean.text(
    [
      "const envFile = path.join(dir, '" + dotenv + local + "');",
      "test('" + dotenv + local + " loading is shared', () => {",
      'config/' + dotenv + '.development' + local,
      'cp ' + dotenv + '.example ' + dotenv + '.test' + local,
    ].join('\n'),
    'file',
  );
  expect(clean.report.findings).toEqual([]);
  const hosts = [
    'nas' + local,
    'http://build-01' + local + ':8080/status',
    'db.team' + '.internal',
    'wiki' + '.corp',
    'cookie domain=.apps' + '.corp',
    'app' + dotenv + local,
    ['192', '168', '0', '10'].join('.'),
    'proxy=' + ['10', '0', '0', '1'].join('.') + ':3128',
  ];
  const scan = new PrivacyScan(policy);
  scan.text(hosts.join('\n'), 'file');
  expect(scan.report.findings.map((f) => [f.category, f.level])).toEqual(
    hosts.map(() => ['internal-host', 'REVIEW']),
  );
});

it('treats an unquoted value in a const, let or var declaration as a reference', () => {
  const policy = {
    profile: 'personal' as const,
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  };
  const name = ['API', 'KEY'].join('_');
  const clean = new PrivacyScan(policy);
  clean.text(
    [
      'const ' + name + ' = API_CONFIG.kindergartenKey;',
      'const CHILDCARE_' + name + ' = config.childcareKey;',
      'export const SERVICE_TOKEN = loadedToken;',
      '  let ' + name + ' = options?.apiKey;',
      'for (var AUTH_TOKEN = initialToken; ;) {',
    ].join('\n'),
    'file',
    false,
    true,
  );
  expect(clean.report.findings).toEqual([]);
  const literal = 'v'.repeat(12);
  const lines = [
    name + '=' + literal,
    name + ' = settings.' + literal,
    'export ' + name + '=' + literal,
    'const ' + name + " = '" + literal + "';",
    'const other = 1; ' + name + '=' + literal,
  ];
  const scan = new PrivacyScan(policy);
  scan.text(lines.join('\n'), 'file', false, true);
  expect(scan.report.findings.map((f) => f.category)).toEqual(lines.map(() => 'credential'));
});

it('separates credentials from environment references, identifiers, Git URLs and images', () => {
  const scan = new PrivacyScan({
    profile: 'personal',
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  });
  const key = ['SERVICE', 'SECRET', 'KEY'].join('_');
  const accessKey = ['SERVICE', 'SECRET', 'ACCESS', 'KEY'].join('_');
  scan.text(
    [
      key + '=p@ss!$%*',
      key + '="prefix$VALUE"',
      'password' + '=a!b#c',
      accessKey + '=fixture#only',
    ].join('\n'),
    'config',
  );
  expect(scan.report.findings.map((f) => f.category)).toEqual(Array(4).fill('credential'));
  const clean = new PrivacyScan(scan.policy);
  clean.text(
    [
      key + '=$' + '{MY_VALUE}',
      'const token = accessToken;',
      'const sessionId = sessionIdentifier;',
      'const token = sign(a, b);',
      'const token = headers[name];',
      'git' + '@github.com:org/sample.git',
      'logo' + '@2x.png',
    ].join('\n'),
    'file',
  );
  const author = ['noreply', 'anthropic.com'].join('@');
  clean.text('Co-authored-by: Assistant <' + author + '>', 'message');
  clean.identity('Web', ['noreply', 'github.com'].join('@'), 'commit/committer');
  clean.file('src/log/prompt-builder.ts', zero, 'index');
  expect(clean.report.findings).toEqual([]);
  clean.text(author, 'file');
  expect(clean.report.findings[0]?.category).toBe('email');
});

it('flags secret keys that start with sk but not words that merely contain it', () => {
  const policy = {
    profile: 'personal' as const,
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  };
  const scan = new PrivacyScan(policy);
  const hyphen = 'sk' + '-' + 'x'.repeat(24);
  scan.text(
    [
      hyphen,
      'key: "' + 'sk' + '-proj-' + 'a1'.repeat(12) + '"',
      'Bearer=' + hyphen,
      'sk' + '_live_' + 'b2'.repeat(12),
      'sk' + '_test_' + 'c3'.repeat(12),
      'sk' + '_' + 'd4'.repeat(24),
    ].join('\n'),
    'config',
  );
  expect(scan.report.findings.map((f) => f.category)).toEqual(Array(6).fill('credential'));
  const clean = new PrivacyScan(policy);
  clean.text(
    [
      'case_study_url: "/project/automation/risk' +
        '-alert-bot-location-based-weather-disaster-notifications/"',
      'slug: task' + '-queue-worker-retry-and-backoff-settings',
      'id: disk' + '_usage_report_monthly_summary_export_v2',
      'mask' + '_live_region_overlay_segments_0001',
      'sk' + '-short',
      'sk' + '_test_short',
    ].join('\n'),
    'file',
  );
  expect(clean.report.findings).toEqual([]);
});

it('flags written-out conversation and prompt records but not code that only passes them along', () => {
  const policy = {
    profile: 'personal' as const,
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  };
  // 검사기가 이 파일을 대화 기록으로 보지 않도록 낱말을 쪼개 조립한다.
  const role = (name: string) => '"ro' + 'le": "' + name + '", ';
  const content = (value: string) => '"con' + 'tent": ' + value;
  const key = (name: string, value: string) => '"' + name + '": ' + value;
  const scan = new PrivacyScan(policy);
  scan.text(
    [
      '{' + role('user') + content('"written out question"}'),
      "{'ro" + "le': 'assistant', 'con" + "tent': 'written out answer'}",
      '{' + role('user') + content('[{"type": "text"}]}'),
      '{' + role('user') + content('f"Summarize: {text}"}'),
      '[{' +
        role('system') +
        content('SYSTEM},') +
        ' {' +
        role('user') +
        content('"written out question"}]'),
      '{' + role('user') + content(''),
      '{' + role('system') + content('"""You are'),
    ].join('\n'),
    'file',
    false,
    true,
  );
  expect(scan.report.findings.map((f) => f.category)).toEqual(Array(7).fill('transcript'));
  const records = new PrivacyScan(policy);
  records.text(
    [
      '{' + key('pro' + 'mpt', '"Write a summary"}'),
      '{' + key('mess' + 'ages', '[{'),
      '{' + key('mess' + 'ages', '['),
      '{' + key('system_pro' + 'mpt', "'You are'}"),
    ].join('\n'),
    'file',
  );
  expect(records.report.findings.map((f) => f.category)).toEqual(Array(4).fill('prompt-record'));
  const clean = new PrivacyScan(policy);
  clean.text(
    [
      '        mess' + 'ages=[{' + role('user') + content('prompt}],'),
      '{' + role('user') + content('build_prompt(topic)}'),
      '{ ' + role('system') + content('this.system },'),
      '{' + role('user') + content('await render(item)}'),
      '{' + role('user') + content('parts[0]}'),
      '{' + role('assistant') + content('null}'),
      'reply = {' + role('assistant') + content('""}'),
      "reply = {'ro" + "le': 'assistant', 'con" + "tent': ''}",
      '{' + role('user') + content('[]}'),
      '    calls = {"llm": 0, ' + key('pro' + 'mpt', '""}'),
      'state = {' + key('mess' + 'ages', '[]}'),
      'body = {' + key('pro' + 'mpt', 'prompt}'),
    ].join('\n'),
    'file',
    false,
    true,
  );
  expect(clean.report.findings).toEqual([]);
});

it('checks a long single line with many roles in bounded time', () => {
  const scan = new PrivacyScan({
    profile: 'personal',
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  });
  const started = performance.now();
  scan.text(('{"ro' + 'le":"user","parts":1},').repeat(32000), 'file');
  expect(scan.report.findings).toEqual([]);
  expect(performance.now() - started).toBeLessThan(5000);
});

it('uses the actual remote branch tip and requests a fetch if that commit is missing locally', async () => {
  const { root, gate, git, write } = fixture();
  const target = join(root, 'other');
  git('clone', '--local', '.', target);
  git('remote', 'add', 'origin', target);
  write('file.txt', contact);
  git('add', 'file.txt');
  git('commit', '-m', 'must scan');
  git('-C', target, 'fetch', '--quiet', 'origin', branch + ':refs/heads/other');
  expect((await gate.checkOrigin()).report).toMatchObject({ status: 'BLOCKED', commits: 1 });
  git(
    '-C',
    target,
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'user.name=Fixture',
    'commit',
    '--allow-empty',
    '-m',
    'remote only',
  );
  await expect(gate.checkOrigin()).rejects.toThrow(/Fetch before rechecking/);
});

it('keeps manual review tied to the exact blob and does not waive text credentials', async () => {
  const { git, write, gate } = fixture();
  write('debug.log', 'safe');
  git('add', 'debug.log');
  const allowCurrent = () =>
    write(
      '.git/dispatcher-privacy.json',
      JSON.stringify({ reviewedBlobs: [git('rev-parse', ':debug.log')] }),
    );
  allowCurrent();
  expect((await gate.staged()).status).toBe('PASS');
  write('debug.log', contact);
  git('add', 'debug.log');
  expect((await gate.staged()).findings.some((f) => f.category === 'artifact')).toBe(true);
  allowCurrent();
  expect((await gate.staged()).findings[0]?.category).toBe('email');
});

it('does not overwrite existing hooks or install a partial set on conflict', async () => {
  const { root, write } = fixture();
  write('fake.js', '');
  write('.git/hooks/pre-push', 'owned');
  await expect(installPrivacyHooks(root, join(root, 'fake.js'))).rejects.toThrow(/Existing/);
  expect(readFileSync(join(root, '.git/hooks/pre-push'), 'utf8')).toBe('owned');
  expect(existsSync(join(root, '.git/hooks/pre-commit'))).toBe(false);
});

it('refuses to install when a hooks path is set in global or repository settings and writes nothing', async () => {
  const { root, git, write } = fixture();
  write('fake.js', '');
  const shared = join(root, 'shared-hooks');
  const globalConfig = join(root, 'global.gitconfig');
  git('config', '--file', globalConfig, 'core.hooksPath', shared);
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  await expect(installPrivacyHooks(root, join(root, 'fake.js'))).rejects.toThrow(
    /Custom hooks path/,
  );
  vi.stubEnv('GIT_CONFIG_GLOBAL', emptyGitConfig);
  git('config', 'core.hooksPath', 'shared-hooks');
  await expect(installPrivacyHooks(root, join(root, 'fake.js'))).rejects.toThrow(
    /Custom hooks path/,
  );
  expect(existsSync(shared)).toBe(false);
  expect(existsSync(join(root, '.git/hooks/pre-commit'))).toBe(false);
});

it('installs the full hook set into a clean repository and refuses to replace it afterwards', async () => {
  const { root, write } = fixture();
  write('fake.js', '');
  await installPrivacyHooks(root, join(root, 'fake.js'));
  const names = ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push'];
  const installed = names.map((name) => readFileSync(join(root, '.git/hooks', name), 'utf8'));
  for (const script of installed) expect(script).toMatch(/^#!\/bin\/sh\nexec '[^\n]+' privacy \S/);
  await expect(installPrivacyHooks(root, join(root, 'fake.js'))).rejects.toThrow(/Existing/);
  expect(names.map((name) => readFileSync(join(root, '.git/hooks', name), 'utf8'))).toEqual(
    installed,
  );
});

it('never forwards blocked data, even to a local AI', async () => {
  const { gate, git, write } = fixture();
  write('contact.txt', contact);
  git('add', 'contact.txt');
  expect(await gate.staged()).toMatchObject({ status: 'BLOCKED', contextReview: 'NOT_RUN' });
  expect(localFetch).not.toHaveBeenCalled();
});

it('prepares a stable direct review without model calls or granting automatic approval', async () => {
  const { root, git, write } = fixture();
  const gate = new PrivacyGate(root, undefined, 'agent');
  const initial = await gate.staged('release notes');
  expect(initial).toMatchObject({
    status: 'AWAITING_REVIEW',
    contextReview: 'PENDING',
    findings: [],
  });
  expect(initial.reviewId).toMatch(/^[a-f0-9]{64}$/);
  expect(() => requirePrivacyPass(initial)).toThrow();
  expect((await gate.staged('release notes')).reviewId).toBe(initial.reviewId);
  expect((await gate.staged('different message')).reviewId).not.toBe(initial.reviewId);
  write('base.txt', 'changed');
  git('add', 'base.txt');
  expect((await gate.staged('release notes')).reviewId).not.toBe(initial.reviewId);
  expect((await gate.message('draft')).contextReview).toBe('PENDING');
  const blocked = await gate.staged(contact);
  expect(blocked).toMatchObject({ status: 'BLOCKED', contextReview: 'NOT_RUN' });
  expect(blocked.reviewId).toBeUndefined();
  expect(localFetch).not.toHaveBeenCalled();
});

it('binds direct push review to the exact destination and revision', async () => {
  const { root, git, write, update } = fixture();
  const gate = new PrivacyGate(root, undefined, 'agent');
  write('base.txt', 'modified');
  git('add', 'base.txt');
  git('commit', '-m', 'change');
  const report = await gate.outgoing([update()], 'https://example.invalid/a');
  expect(report).toMatchObject({ status: 'AWAITING_REVIEW', commits: 1, files: 1 });
  expect((await gate.outgoing([update()], 'https://example.invalid/b')).reviewId).not.toBe(
    report.reviewId,
  );
  git('commit', '--allow-empty', '-m', 'new tip');
  expect((await gate.outgoing([update()], 'https://example.invalid/a')).reviewId).not.toBe(
    report.reviewId,
  );
  expect(localFetch).not.toHaveBeenCalled();
});

it('rejects an unconfigured reviewer and never accepts a pattern-only pass', async () => {
  vi.stubEnv('AI_DISPATCHER_PRIVACY_MODEL', '');
  const { gate } = fixture();
  const report = await gate.staged();
  expect(report).toMatchObject({ status: 'BLOCKED', contextReview: 'ERROR' });
  expect(localFetch).not.toHaveBeenCalled();
  expect(() =>
    requirePrivacyPass({ ...report, status: 'PASS', contextReview: 'NOT_RUN' }),
  ).toThrow();
});

it.each([
  ['manual', reply('{"verdict":"REVIEW","findings":[{"record":1,"reason":"identity"}]}'), 'REVIEW'],
  ['no evidence', reply('{"verdict":"REVIEW","findings":[]}'), 'ERROR'],
  [
    'invented record',
    reply('{"verdict":"BLOCK","findings":[{"record":2,"reason":"identity"}]}'),
    'ERROR',
  ],
  [
    'untrusted prose',
    reply(JSON.stringify({ verdict: 'BLOCK', findings: [{ record: 1, reason: contact }] })),
    'ERROR',
  ],
  ['refused', reply('{"verdict":"BLOCK","findings":[{"record":1,"reason":"project"}]}'), 'BLOCK'],
  ['truncated', reply('{"verdict":"PASS","findings":[]}', 'length'), 'ERROR'],
  [
    'truncated input',
    fixtureResponse({
      truncated: true,
      choices: [
        { finish_reason: 'stop', message: { content: '{"verdict":"PASS","findings":[]}' } },
      ],
    }),
    'ERROR',
  ],
  [
    'inconsistent',
    reply('{"verdict":"PASS","findings":[{"record":1,"reason":"identity"}]}'),
    'ERROR',
  ],
  ['malformed', reply(contact), 'ERROR'],
  ['unexpected output', reply('{"verdict":"PASS","findings":[],"value":"unexpected"}'), 'ERROR'],
] as const)(
  'refuses %s AI results without echoing model output',
  async (_case, response, expected) => {
    const { gate } = fixture();
    vi.mocked(localFetch)
      .mockResolvedValueOnce(fixtureResponse({ data: [{ id: 'test-reviewer' }] }))
      .mockResolvedValueOnce(response);
    const report = await gate.message('Public change description');
    expect(report).toMatchObject({ status: 'BLOCKED', contextReview: expected });
    expect(JSON.stringify(report)).not.toContain(contact);
  },
);

it('blocks a native commit on AI timeout and checks again after an index change', async () => {
  const { git, root, write, base, gate } = fixture();
  write('safe.txt', 'plain text');
  const http = vi.mocked(localFetch);
  http.mockRejectedValueOnce(new Error('timeout ' + contact));
  await expect(new GitHubManager(root).commitIntegration('TASK-123', 'safe')).rejects.toMatchObject(
    { code: 'PRIVACY_BLOCKED' },
  );
  expect(git('rev-parse', 'HEAD')).toBe(base);
  http.mockImplementationOnce(async () => {
    write('safe.txt', 'new version');
    git('add', 'safe.txt');
    return fixtureResponse({ data: [{ id: 'test-reviewer' }] });
  });
  await expect(gate.staged()).rejects.toThrow(/changed during AI review/);
  expect(await gate.staged()).toMatchObject({ status: 'PASS', contextReview: 'PASS' });
});

it('requires the final chunk of a deleted intermediate version to pass AI review', async () => {
  const { git, gate, write, update } = fixture();
  write('old.txt', 'x'.repeat(8500) + 'last fragment');
  git('add', 'old.txt');
  git('commit', '-m', 'first');
  git('rm', 'old.txt');
  git('commit', '-m', 'remove');
  let parts = 0;
  vi.mocked(localFetch).mockImplementation(async (host, path, options) => {
    expect(host).toBe('http://127.0.0.1:8080');
    if (path === '/v1/models') return fixtureResponse({ data: [{ id: 'test-reviewer' }] });
    parts++;
    return JSON.stringify(options?.body).includes('last fragment')
      ? reply('{"verdict":"BLOCK","findings":[{"record":1,"reason":"confidential"}]}')
      : reply('{"verdict":"PASS","findings":[]}');
  });
  expect(await gate.outgoing([update()])).toMatchObject({
    status: 'BLOCKED',
    contextReview: 'BLOCK',
  });
  expect(parts).toBeGreaterThan(1);
});

it('checks all parts and reports masked ranges, preserving BLOCK after later REVIEW and PASS', async () => {
  const { gate, git, write } = fixture();
  const filename = 'private-sample.txt';
  write(filename, 'line\n'.repeat(3400));
  git('add', filename);
  let count = 0;
  vi.mocked(localFetch).mockImplementation(async (_host, path, options) => {
    if (path === '/v1/models') return fixtureResponse({ data: [{ id: 'test-reviewer' }] });
    const body = options.body as { messages: { content: string }[] };
    const { records } = JSON.parse(body.messages[1]!.content) as {
      records: { id: number; path?: string }[];
    };
    const record = records.find((r) => r.path === filename)!.id;
    const verdict = ['REVIEW', 'BLOCK', 'REVIEW'][count++] ?? 'PASS';
    return reply(
      JSON.stringify({
        verdict,
        findings: verdict === 'PASS' ? [] : [{ record, reason: 'project' }],
      }),
    );
  });
  const report = await gate.staged();
  expect(report).toMatchObject({
    status: 'BLOCKED',
    contextReview: 'BLOCK',
    reviewedParts: count,
    totalParts: count,
  });
  expect(count).toBeGreaterThan(3);
  expect(report.findings.map((f) => f.level)).toEqual(['REVIEW', 'BLOCK', 'REVIEW']);
  expect(report.findings[1]).toMatchObject({
    category: 'ai-project',
    part: 2,
    location: expect.stringMatching(/^staged\/index\/path#[a-f0-9]{12}\/file-1\/content:761-/),
    basis: expect.stringContaining('고객'),
    action: expect.stringContaining('확인'),
  });
  expect(JSON.stringify(report)).not.toContain(filename);
  expect(() => requirePrivacyPass(report)).toThrow(/ai-project/);
});

it('reports multiple distinct metadata fields and masks a matched GitHub alias without skipping review', async () => {
  const { gate, git } = fixture();
  const address = '12345+Fixture@users.noreply.github.com';
  git('config', 'user.email', address);
  const http = vi.mocked(localFetch);
  http
    .mockResolvedValueOnce(fixtureResponse({ data: [{ id: 'test-reviewer' }] }))
    .mockResolvedValueOnce(
      reply(
        JSON.stringify({
          verdict: 'REVIEW',
          findings: [
            { record: 2, reason: 'identity' },
            { record: 4, reason: 'uncertain' },
          ],
        }),
      ),
    );
  const report = await gate.staged('release notes');
  const input = JSON.stringify(http.mock.calls.at(-1)![2].body);
  expect(input).not.toContain(address);
  expect(input).toContain('Fixture');
  expect(report.findings.map((f) => f.location)).toEqual([
    'commit/AUTHOR/github-noreply',
    'commit/message',
  ]);
  expect(JSON.stringify(report)).not.toMatch(/Fixture|release notes|12345/);
  expect(report.contextReview).toBe('REVIEW');
});

it('distinguishes an incomplete review from previously valid findings', async () => {
  const { gate } = fixture();
  vi.mocked(localFetch)
    .mockResolvedValueOnce(fixtureResponse({ data: [{ id: 'test-reviewer' }] }))
    .mockResolvedValueOnce(
      reply('{"verdict":"REVIEW","findings":[{"record":1,"reason":"uncertain"}]}'),
    )
    .mockRejectedValueOnce(new Error(contact));
  const result = await gate.message('x'.repeat(10000));
  expect(result).toMatchObject({
    status: 'BLOCKED',
    contextReview: 'ERROR',
    reviewedParts: 1,
    totalParts: 3,
  });
  expect(result.findings.map((f) => f.part)).toEqual([1, 2]);
  expect(JSON.stringify(result)).not.toContain(contact);
});

it('counts omitted findings and preserves a late blocking issue in a bounded report', () => {
  const scan = new PrivacyScan({
    profile: 'personal',
    blockedTerms: [],
    workEmailDomains: [],
    pushTargets: [],
    reviewedBlobs: [],
  });
  for (let part = 1; part <= 32; part++) scan.flag('ai-uncertain', 'message', 'REVIEW', part);
  scan.flag('ai-confidential', 'message', 'BLOCK', 33);
  expect(scan.report.findings).toHaveLength(30);
  expect(scan.report.omittedFindings).toBe(3);
  expect(scan.report.findings.some((item) => item.level === 'BLOCK' && item.part === 33)).toBe(
    true,
  );
});

it('keeps local term checks on the original noreply address before normalizing metadata', async () => {
  const { gate, git, write } = fixture();
  git('config', 'user.email', '12345+Fixture@users.noreply.github.com');
  write('.git/dispatcher-privacy.json', JSON.stringify({ blockedTerms: ['12345+'] }));
  const report = await gate.staged();
  expect(report).toMatchObject({ status: 'BLOCKED', contextReview: 'NOT_RUN' });
  expect(report.findings[0]?.category).toBe('local-identifier');
  expect(localFetch).not.toHaveBeenCalled();
});
