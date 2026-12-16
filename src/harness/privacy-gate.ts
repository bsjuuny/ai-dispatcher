import { createHash } from 'node:crypto';
import { runProcess } from '../process/process-runner.js';
import type { ProcessExecutor } from './herdr-adapter.js';
import { loadPrivacyPolicy, PrivacyScan, privacyFailure, requirePrivacyPass } from './privacy-policy.js';
import { reviewContext, type ReviewItem } from './privacy-context.js';

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const raw = ['--no-renames', '--raw', '--no-abbrev', '--diff-filter=ACMRT', '-z', '--no-ext-diff', '--no-textconv'];

function gitIdentity(label: string, name: string, email: string): ReviewItem {
  const alias = /^\d+\+([^@]+)@users\.noreply\.github\.com$/i.exec(email)
    ?? /^([^@]+)@users\.noreply\.github\.com$/i.exec(email);
  // The deterministic checks always see the original address. Avoid repeating an account ID to the model.
  if (alias && alias[1]!.toLowerCase() === name.toLowerCase()) {
    return { label: label + '/github-noreply', text: name };
  }
  return { label, text: name + ' <' + email + '>' };
}

function check(condition: unknown): asserts condition {
  if (!condition) throw privacyFailure('Privacy check incomplete: invalid Git data.');
}

export interface RefUpdate {
  local: string;
  tip: string;
  remote: string;
  old: string;
}

export class PrivacyGate {
  constructor(private readonly cwd: string, private readonly execute: ProcessExecutor = runProcess,
    private readonly mode: 'local' | 'agent' = 'local') {}

  // Interactive review prepares evidence only. It cannot authorize an automated commit or push.
  private async review(scan: PrivacyScan, stage: Parameters<typeof reviewContext>[1], items: ReviewItem[], scope: unknown) {
    if (this.mode === 'local') return reviewContext(scan, stage, items);
    if (scan.report.status !== 'PASS') return scan.report;
    const digest = createHash('sha256').update(JSON.stringify([this.cwd, stage, scan.policy, scope]));
    for (const item of items) digest.update('\n').update(JSON.stringify(item));
    scan.report.reviewId = digest.digest('hex');
    scan.report.status = 'AWAITING_REVIEW';
    scan.report.contextReview = 'PENDING';
    return scan.report;
  }

  private async git(args: string[], stdinContent?: string): Promise<string> {
    try {
      const result = await this.execute({
        file: 'git', args, cwd: this.cwd, timeoutMs: 60_000, stdinContent,
        env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      });
      if (result.exitCode === 0 && !result.timedOut) return result.stdout;
    } catch {
      // Git 오류에는 경로, URL이나 인증정보가 포함될 수 있다.
    }
    throw privacyFailure('Privacy check incomplete: Git read failed.');
  }

  private async scanner() {
    const dir = (await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd();
    check(dir);
    try {
      return new PrivacyScan(loadPrivacyPolicy(dir));
    } catch {
      throw privacyFailure('Privacy check incomplete: invalid local dispatcher-privacy.json.');
    }
  }

  private async stagedSnapshot() {
    const branch = await this.git(['branch', '--show-current']);
    const identities = [];
    for (const role of ['AUTHOR', 'COMMITTER']) {
      const ident = await this.git(['var', 'GIT_' + role + '_IDENT']);
      const parts = /^(.+) <([^<>]*)> \d+ [+-]\d{4}$/.exec(ident.trimEnd());
      check(parts);
      identities.push({ name: parts[1]!, email: parts[2]!, role });
    }
    const rawChanges = await this.git(['diff', '--cached', ...raw, '--']);
    return { branch, identities, rawChanges };
  }

  async staged(message?: string) {
    const scan = await this.scanner();
    const snapshot = await this.stagedSnapshot();
    const items: ReviewItem[] = [{ label: 'branch', text: snapshot.branch }];
    scan.text(snapshot.branch, 'branch');
    for (const { name, email, role } of snapshot.identities) {
      scan.identity(name, email, role);
      items.push(gitIdentity(role, name, email));
    }
    if (message !== undefined) scan.text(message, 'message');
    if (message !== undefined) items.push({ label: 'message', text: message });
    await this.files(scan, snapshot.rawChanges, items);
    const report = await this.review(scan, message === undefined ? 'staged' : 'commit', items, snapshot);
    if (report.status !== 'BLOCKED' && JSON.stringify(snapshot) !== JSON.stringify(await this.stagedSnapshot())) {
      throw privacyFailure('Index, branch or identity changed during AI review. Check again.');
    }
    return report;
  }

  async message(message: string) {
    const scan = await this.scanner();
    scan.text(message, 'message');
    return this.review(scan, 'pull-request', [{ label: 'pull-request', text: message }], null);
  }

  async checkOrigin(branch?: string, expectedRevision?: string) {
    const current = branch ?? (await this.git(['branch', '--show-current'])).trim();
    check(current);
    const tip = (await this.git(['rev-parse', '--verify', 'HEAD'])).trim();
    check(oid.test(tip) && (!expectedRevision || expectedRevision === tip));
    const destination = (await this.git(['remote', 'get-url', '--push', '--all', 'origin'])).trimEnd();
    check(destination && !/[\r\n]/.test(destination));
    const update = { local: current, tip, remote: 'refs/heads/' + current, old: '0'.repeat(tip.length) };
    const report = await this.outgoing([update], destination, true);
    if (report.status !== 'BLOCKED') {
      const remote = await this.git(['remote', 'get-url', '--push', '--all', 'origin']);
      const latest = await this.git(['rev-parse', '--verify', 'HEAD']);
      const active = await this.git(['branch', '--show-current']);
      if (remote.trimEnd() !== destination || latest.trim() !== tip || active.trim() !== current) {
        throw privacyFailure('Push target or revision changed during AI review. Check again.');
      }
    }
    return { report, tip };
  }

  async integration(branch: string, expectedRevision?: string) {
    const { report, tip } = await this.checkOrigin(branch, expectedRevision);
    requirePrivacyPass(report);
    return tip;
  }

  async outgoing(updates: RefUpdate[], destination?: string, resolveBranch = false) {
    const scan = await this.scanner();
    const items: ReviewItem[] = destination ? [{ label: 'destination', text: destination }] : [];
    if (destination !== undefined) {
      check(destination && !/[\r\n]/.test(destination));
      if (/^https?:\/\/[^/]*@/i.test(destination) || /[?#]/.test(destination)) scan.flag('remote-credentials', 'destination');
      if (destination.startsWith('-') || destination.includes('::') && !destination.includes('://')) scan.flag('unsupported-remote', 'destination');
      if (scan.policy.pushTargets.length && !scan.policy.pushTargets.includes(destination)) scan.flag('unexpected-remote', 'destination');
    }
    const include = new Set<string>();
    const exclude = new Set<string>();
    let newBranch = false;
    for (const { local, tip, remote, old } of updates) {
      check(oid.test(tip) && oid.test(old) && old.length === tip.length && local && remote);
      scan.text(local, 'local-ref');
      scan.text(remote, 'remote-ref');
      items.push({ label: 'local-ref', text: local }, { label: 'remote-ref', text: remote });
      if (/^0+$/.test(tip)) continue;
      if (!remote.startsWith('refs/heads/')) scan.flag('unsupported-ref', 'remote-ref', 'REVIEW');
      include.add(tip);
      if (/^0+$/.test(old)) newBranch = true;
      else exclude.add(old);
    }
    if (!include.size || scan.report.status !== 'PASS') return this.review(scan, 'push', items, updates);
    check((await this.git(['rev-parse', '--is-shallow-repository'])).trim() === 'false');
    // 훅에는 실제 기준점이 전달된다. 수동 검사와 하네스 전송은 대상 브랜치를 직접 조회한다.
    if (newBranch && destination) {
      const heads = await this.git(['ls-remote', '--heads', '--refs', '--', destination]);
      const refs = new Map<string, string>();
      for (const row of heads.split(/\r?\n/).filter(Boolean)) {
        const [id, ref] = row.split('\t');
        check(id && oid.test(id) && ref && ref.startsWith('refs/heads/'));
        refs.set(ref, id);
      }
      const base = resolveBranch ? refs.get(updates[0]!.remote) : undefined;
      const tips = base ? [base] : [...refs.values()];
      if (tips.length) {
        const known = await this.git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], tips.join('\n') + '\n');
        for (const row of known.trimEnd().split(/\r?\n/)) {
          const [id, type] = row.split(' ');
          if (id && oid.test(id) && type === 'commit') exclude.add(id);
        }
        if (base && !exclude.has(base)) throw privacyFailure('Remote branch tip missing locally. Fetch before rechecking.');
      }
    }
    const revisions = [...include, ...Array.from(exclude, id => '^' + id)].join('\n') + '\n';
    const history = await this.git(['log', '--no-show-signature', '--no-notes', '--no-use-mailmap',
      '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B', '-z', '--stdin'], revisions);
    if (!history) return this.review(scan, 'push', items, [updates, revisions]);
    const fields = history.split('\0');
    check(fields.pop() === '' && fields.length % 6 === 0);
    const ids: string[] = [];
    for (let i = 0; i < fields.length; i += 6) {
      const id = fields[i]!;
      check(oid.test(id));
      ids.push(id);
      const label = id.slice(0, 12);
      scan.identity(fields[i + 1]!, fields[i + 2]!, label + '/author');
      scan.identity(fields[i + 3]!, fields[i + 4]!, label + '/committer');
      scan.text(fields[i + 5]!, label + '/message');
      items.push(gitIdentity(label + '/author', fields[i + 1]!, fields[i + 2]!),
        gitIdentity(label + '/committer', fields[i + 3]!, fields[i + 4]!),
        { label: label + '/message', text: fields[i + 5]! });
    }
    scan.report.commits = ids.length;
    await this.files(scan, await this.git(['diff-tree', '--stdin', '--root', '--diff-merges=first-parent', '-r', ...raw], ids.join('\n') + '\n'), items);
    return this.review(scan, 'push', items, [updates, revisions, ids]);
  }

  private async files(scan: PrivacyScan, data: string, evidence: ReviewItem[]) {
    if (!data) return;
    const items = data.split('\0');
    check(items.pop() === '');
    const blobs = new Map<string, { where: string; source: boolean; path: string }>();
    let revision = 'index';
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (oid.test(item)) {
        revision = item.slice(0, 12);
        continue;
      }
      const [, mode, , id, status] = item.split(' ');
      const path = items[++i];
      check(item.startsWith(':') && mode && id && oid.test(id) && status && path);
      const where = scan.file(path, id, revision);
      const reference = where + '/file-' + scan.report.files;
      evidence.push({ label: reference + '/path', text: path });
      if (mode === '160000') scan.flag('submodule', where, 'REVIEW');
      else {
        const source = /\.(?:[cm]?[jt]sx?|java|kt|py|go|rs|cs|php|rb|swift|vue|svelte)$/i.test(path);
        if (!source || !blobs.has(id)) blobs.set(id, { where: reference, source, path });
      }
    }
    if (!blobs.size) return;
    const sizes = await this.git(['cat-file', '--batch-check'], [...blobs.keys()].join('\n') + '\n');
    const rows = sizes.trimEnd().split(/\r?\n/);
    check(rows.length === blobs.size);
    for (const row of rows) {
      const [id, type, size] = row.split(' ');
      check(id && type === 'blob' && size && /^\d+$/.test(size));
      const blob = blobs.get(id);
      check(blob);
      const { where, source, path } = blob;
      blobs.delete(id);
      const reviewed = scan.policy.reviewedBlobs.includes(id);
      if (Number(size) > 2 * 1024 * 1024) {
        if (!reviewed) scan.flag('large-blob', where, 'REVIEW');
        continue;
      }
      const text = await this.git(['cat-file', 'blob', id]);
      if (/[\0\uFFFD]/.test(text) || text.startsWith('version https://git-lfs.github.com/spec/')) {
        if (!reviewed) scan.flag('binary-or-lfs', where, 'REVIEW');
      } else {
        scan.text(text, where, reviewed, source);
        evidence.push({ label: where + '/content', path, text });
      }
    }
  }
}
