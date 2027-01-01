import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { shortHash } from '../logging/redaction.js';
import { DispatcherError } from '../models/error.js';

const policySchema = z
  .object({
    profile: z.enum(['personal', 'work']).default('personal'),
    reviewModel: z.string().trim().min(1).max(200).optional(),
    reviewPort: z.number().int().min(1).max(65535).optional(),
    blockedTerms: z.array(z.string().trim().min(2).max(256)).max(500).default([]),
    workEmailDomains: z.array(z.string().regex(/^[a-z0-9.-]+$/i)).default([]),
    pushTargets: z.array(z.string().trim().min(1)).default([]),
    reviewedBlobs: z.array(z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)).default([]),
  })
  .strict();

export function loadPrivacyPolicy(gitDir: string) {
  let json = '{}';
  try {
    json = readFileSync(join(gitDir, 'dispatcher-privacy.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return policySchema.parse(JSON.parse(json.replace(/^\uFEFF/, '')));
}

export type PrivacyPolicy = ReturnType<typeof loadPrivacyPolicy>;
export type Finding = {
  level: 'BLOCK' | 'REVIEW';
  category: string;
  location: string;
  part?: number;
  basis: string;
  action: string;
};
// Only fixed descriptions reach logs. Neither paths nor model-generated prose are safe to echo.
const guidance: Record<string, [string, string]> = {
  'ai-identity': [
    '실명·연락처 또는 여러 단서로 개인을 식별할 가능성',
    '공개할 별칭과 작성자 정보를 확인하고 불필요한 개인 단서를 제거하세요.',
  ],
  'ai-project': [
    '비공개 프로젝트나 고객을 식별할 가능성',
    '고객명과 내부 명칭을 일반화하고 공개 범위를 확인하세요.',
  ],
  'ai-confidential': [
    '업무 기밀이나 다른 프로젝트 정보가 포함될 가능성',
    '해당 자료의 공유 권한을 확인하고 기밀을 제외하세요.',
  ],
  'ai-unnecessary': [
    '작업 범위 밖 기록이나 대화 원문이 포함될 가능성',
    '작업에 필요한 부분만 남기고 로그와 원문을 제외하세요.',
  ],
  'ai-uncertain': [
    '해당 항목의 공개 가능 여부를 판단할 문맥 부족',
    '표시된 항목과 공개 대상을 대조하고 모호한 설명을 보완해 다시 검사하세요.',
  ],
  'ai-not-configured': ['로컬 검토 모델 또는 포트 미설정', '검토 모델과 포트 설정을 확인하세요.'],
  'ai-model-unavailable': [
    '지정한 모델을 사용할 수 없음',
    '로컬 서버의 모델 목록과 설정을 대조하세요.',
  ],
  'ai-invalid-decision': [
    '판정 형식 또는 근거 항목 번호가 유효하지 않음',
    '구조화된 응답을 지원하는 모델로 다시 검사하세요.',
  ],
  'ai-review-size': ['검토 가능한 분량 초과', '변경을 더 작은 단위로 나누어 검사하세요.'],
  'ai-review-failed': [
    '검토 서버 오류 또는 응답 미완료',
    '로컬 서버 상태와 응답 제한을 확인한 뒤 전체를 다시 검사하세요.',
  ],
  'git-email': [
    '승인되지 않은 Git 이메일',
    'GitHub 비공개 주소 또는 허용된 업무 주소를 확인하세요.',
  ],
  'local-identifier': ['로컬 금지어와 일치', '표시된 항목에서 식별 가능한 표현을 일반화하세요.'],
  credential: ['인증정보 형식 감지', '실제 인증정보를 제거하고 노출 여부를 확인하세요.'],
  email: ['이메일 주소 형식 감지', '연락처가 필요하면 예시 주소로 바꾸세요.'],
  phone: ['전화번호 형식 감지', '실제 연락처를 제거하고 예시 값을 사용하세요.'],
  identity: ['개인 식별 번호 형식 감지', '식별 번호를 제거하거나 가상의 예시로 바꾸세요.'],
  session: ['세션이나 대화 식별자 감지', '식별자를 제거하고 필요한 결정만 요약하세요.'],
  transcript: ['대화 기록 형식 감지', '대화 원문을 제외하고 결과를 요약하세요.'],
  'local-path': ['로컬 절대 경로 감지', '저장소 상대 경로나 환경변수로 바꾸세요.'],
  'internal-host': ['내부 네트워크 주소 감지', '예시 주소나 환경변수로 대체하세요.'],
  'usage-record': ['사용량 기록 감지', '원본 사용량 기록을 제외하세요.'],
  'prompt-record': ['프롬프트 기록 형식 감지', '프롬프트 원문을 제거하고 필요한 결론만 남기세요.'],
  'private-file': [
    '비공개 설정 또는 키 파일 감지',
    '전송 대상에서 제외하고 추적 상태를 확인하세요.',
  ],
  artifact: [
    '로그·임시 파일 또는 생성물 경로 감지',
    '파일이 필요한지 확인하고 불필요한 산출물을 제외하세요.',
  ],
  'binary-or-lfs': [
    '텍스트로 검증할 수 없는 파일',
    '실제 파일 내용과 메타데이터를 별도로 검토하세요.',
  ],
  'large-blob': ['자동 검사 크기 한도 초과', '해당 파일 버전을 별도로 검토하세요.'],
  'unexpected-remote': ['허용 목록 밖의 대상', '원격 저장소 주소와 공유 권한을 확인하세요.'],
  'remote-credentials': [
    '원격 주소에 인증정보나 매개변수 포함 가능성',
    '주소에서 민감값을 제거하고 자격 증명 관리자를 사용하세요.',
  ],
};
export function formatFinding(f: Finding): string {
  return [f.level, f.category, f.location, f.part && 'part-' + f.part, f.basis, f.action]
    .filter(Boolean)
    .join(' | ');
}
export type PrivacyReport = {
  status: 'PASS' | 'BLOCKED' | 'AWAITING_REVIEW';
  contextReview: 'NOT_RUN' | 'PENDING' | 'PASS' | 'REVIEW' | 'BLOCK' | 'ERROR';
  reviewId?: string;
  files: number;
  commits: number;
  findings: Finding[];
  reviewedParts: number;
  totalParts: number;
  omittedFindings: number;
};

// sk 키는 앞 글자가 영문자·숫자가 아닐 때만 잡는다. 'risk-…', 'task-…' 같은 긴 주소·식별자를 키로 보지 않기 위해서다.
const blocked: Array<[string, RegExp]> = [
  [
    'credential',
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[A-Z0-9]{16}|(?<![A-Za-z0-9])sk(?:-[\w-]{20,}|_(?:live|test)_\w{16,}|_[A-Za-z0-9]{32,})|gh[pousr]_\w{20,}|github_pat_\w{20,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|https?:\/\/[^/\s@]{1,128}:[^/\s@]{1,128}@)/,
  ],
  // Google API key, Telegram bot token and Slack token written without a key name.
  ['credential', /AIza[\w-]{30,}|(?<![\w-])\d{8,10}:[\w-]{35}(?![\w-])|xox[abposr]-[\dA-Za-z-]{10,}/],
  ['phone', /(?<![\d-])0(?:2|[3-6][1-5]|70)-\d{3,4}-\d{4}(?![\d-])/],
  ['identity', /(?:계좌|account[_ ]?(?:no|number))[^\d\n]{0,12}\d[\d-]{8,}\d/i],
  ['credential', /\bauthorization["']?\s*:\s*["']?bearer\s+[a-z0-9._~-]{8,}/i],
  ['phone', /(?:^|[^\d])(?:\+82[- ]?1|01)[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)/],
  [
    'identity',
    /(?:^|\D)\d{6}-[1-8]\d{6}(?!\d)|(?:사번|직원번호|employee[_ -]?id)\s*["']?\s*[:=]\s*["']?[\w-]{4,}/i,
  ],
];
const review: Array<[string, RegExp]> = [
  // A home directory is reported only where the path starts. After a path character it
  // is a folder that happens to be named home, as in an import alias or a relative path.
  [
    'local-path',
    /(?:[A-Z]:[\\/]+Users[\\/]+|(?<![\w.@~-])\/(?:home|Users)\/)[^\\/\s"']+|\b[A-Z]:[\\/](?![\\/])[\w.-]+[\\/]+/i,
  ],
  // A host name is read from where its run of name characters starts, so that a dotenv
  // file name such as `.env.local` is recognised as a whole and left out.
  [
    'internal-host',
    /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}\b|(?<![\w.-])(?!\.env(?:\.[\w-]+)+(?![\w.-]))[\w.-]+\.(?:internal|corp|local)\b/i,
  ],
  [
    'usage-record',
    /["'](?:input_tokens|output_tokens|total_cost_usd|remaining_quota)["']\s*:\s*\d/i,
  ],
  // 값이 빈 문자열·빈 배열이면 기록이 아니다. 테스트의 초깃값(`"prompt": ""`)을 잡지 않기 위해서다.
  [
    'prompt-record',
    /["'](?:system_?prompt|user_?prompt|prompt|messages)["']\s*:\s*(?:(["'])(?!\1)|\[(?!\s*\]))/i,
  ],
];

// 대화 기록은 content 값이 글자 그대로 적힌 줄만 잡는다. 값이 변수나 호출로 시작하면 API 요청을 만드는 코드이고
// 대화 원문은 그 줄에 없다. f"…" 같은 접두사 붙은 문자열은 글자 그대로 적힌 값으로 본다.
const transcriptRole = /["']role["']\s*:\s*["'](?:user|assistant|system)["']/gi;
const transcriptContent = /["']content["']\s*:\s*/gi;
function hasTranscript(line: string): boolean {
  for (const role of line.matchAll(transcriptRole)) {
    const start = role.index + role[0].length;
    // role 뒤 1024자 안의 content 만 본다. 범위를 자르지 않으면 role 이 많은 한 줄짜리 파일에서 줄 끝까지 매번 다시 훑는다.
    const after = line.slice(start, start + 1100);
    for (const content of after.matchAll(transcriptContent)) {
      if (content.index > 1024) break;
      const value = after.slice(content.index + content[0].length);
      // 빈 문자열·빈 배열에는 원문이 없다. 응답을 이어 붙이려고 두는 초깃값이다. """ 로 시작하면 글이 이어지므로 잡는다.
      if (/^(?:(["'])\1(?!\1)|\[\s*\])/.test(value)) continue;
      if (!/^(?![a-z]{1,3}["'`])[a-z_$]/i.test(value)) return true;
    }
  }
  return false;
}

// Numbers without separators are reported only when their check digit matches, to keep
// timestamps and ids from being flagged.
function hasUnseparatedRegistrationNumber(line: string): boolean {
  for (const [value] of line.matchAll(/(?<!\d)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[1-8]\d{6}(?!\d)/g)) {
    const sum = [...'234567892345'].reduce((total, weight, index) => total + Number(weight) * Number(value[index]), 0);
    const offset = Number(value[6]) >= 5 ? 2 : 0;
    if ((((11 - (sum % 11)) % 10) + offset) % 10 === Number(value[12])) return true;
  }
  return false;
}

function hasCardNumber(line: string): boolean {
  for (const [value] of line.matchAll(/(?<![\d-])(?:\d{4}[- ]){3}\d{4}(?![\d-])/g)) {
    const digits = [...value.replace(/\D/g, '')].reverse().map(Number);
    const sum = digits.reduce((total, digit, index) => total + (index % 2 ? (digit * 2) % 9 || (digit ? 9 : 0) : digit), 0);
    if (sum % 10 === 0 && digits.some(Boolean)) return true;
  }
  return false;
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

// 설정의 실제 값과 소스의 변수 참조를 구분한다. 금지어와 토큰 패턴은 별도로 검사한다.
function assignmentRisk(line: string, source: boolean): string | undefined {
  const assignment =
    /\b([\w-]{0,90}(?:password|passwd|secret(?:[_-]?(?:access|signing|encryption|auth))?(?:[_-]?key)?|api[_-]?key|private[_-]?key|token|(?:session|thread|conversation)[_-]?id))["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^\s,;]+))/gi;
  for (const match of line.matchAll(assignment)) {
    const key = match[1]!;
    const value = match[2] ?? match[3] ?? match[4]!;
    if (
      !value ||
      /^(?:\$(?:[A-Z_]\w*|\{[A-Z_]\w*\})|%[A-Z_]\w*%|process\.env\.\w+|import\.meta\.env\.\w+)$/i.test(
        value,
      )
    )
      continue;
    if (match[4] && source) {
      if (/^(?:await$|[a-z_$][\w$]*(?:\??\.[\w$]+)*(?:\(|\[)|[=><])/i.test(value)) continue;
      if (/^[a-z_$][\w$]*(?:\??\.[\w$]+)*$/i.test(value)) {
        // 이름이 전부 대문자면 설정 파일식 대입(KEY=값)일 수 있어 잡는다. const·let·var 선언에서는
        // 따옴표 없는 값이 문법상 다른 변수의 참조일 수밖에 없으므로 대문자 이름도 통과시킨다.
        const declared = /(?:^|[\s;{(])(?:const|let|var)\s+$/.test(line.slice(0, match.index));
        if (declared || !/^[A-Z0-9_]+$/.test(key)) continue;
      }
    }
    const session = /(?:session|thread|conversation)[_-]?id$/i.test(key);
    if (value.length >= (session ? 12 : 4)) return session ? 'session' : 'credential';
  }
}

export class PrivacyScan {
  private readonly terms: string[];
  readonly report: PrivacyReport = {
    status: 'PASS',
    contextReview: 'NOT_RUN',
    files: 0,
    commits: 0,
    findings: [],
    reviewedParts: 0,
    totalParts: 0,
    omittedFindings: 0,
  };

  constructor(readonly policy: PrivacyPolicy) {
    this.terms = policy.blockedTerms.map(normalize);
  }

  private allowedEmail(domain: string, identity: boolean): boolean {
    const lower = domain.toLowerCase();
    if (
      /^(?:users\.noreply\.github\.com|noreply\.github\.com|example\.(?:com|net|org)|.+\.(?:invalid|test))$/.test(
        lower,
      )
    )
      return true;
    return (
      identity &&
      this.policy.profile === 'work' &&
      this.policy.workEmailDomains.some((d) => d.toLowerCase() === lower)
    );
  }

  flag(category: string, location: string, level: Finding['level'] = 'BLOCK', part?: number): void {
    this.report.status = 'BLOCKED';
    const [basis, action] = guidance[category] ?? [
      '정보 노출 점검 규칙에 해당',
      '표시된 위치와 유형을 확인하고 조치 후 다시 검사하세요.',
    ];
    const findings = this.report.findings;
    const finding = { category, location, level, basis, action, ...(part && { part }) };
    if (findings.length < 30) findings.push(finding);
    else {
      this.report.omittedFindings++;
      const index = findings.findIndex((item) => item.level === 'REVIEW');
      if (level === 'BLOCK' && index >= 0) findings[index] = finding;
      else if (this.report.contextReview === 'ERROR') findings[findings.length - 1] = finding;
    }
  }

  text(value: string, location: string, reviewed = false, source = false): void {
    const lines = value.split(/\r\n?|\n/);
    for (const [index, line] of lines.entries()) {
      const where = location + ':' + (index + 1);
      const lower = normalize(line);
      if (this.terms.some((term) => lower.includes(term))) this.flag('local-identifier', where);
      for (const match of line.matchAll(/[\w.%+-]{1,64}@([\w.-]{1,253}\.[a-z]{2,63})\b/gi)) {
        const address = match[0].toLowerCase();
        const suffix = line.slice(match.index + address.length);
        if (/^git@/.test(address) && /^(?::|\/)[\w.-]+\//.test(suffix)) continue;
        if (/@[1-4]x\.(?:png|webp|jpg|jpeg|gif|svg)$/.test(address)) continue;
        if (
          location.endsWith('message') &&
          /^co-authored-by:\s/i.test(line) &&
          /^noreply@(?:anthropic|openai|github)\.com$/.test(address)
        )
          continue;
        if (!this.allowedEmail(match[1]!, false)) this.flag('email', where);
      }
      const risk = assignmentRisk(
        line,
        source || /^\s*(?:export\s+)?(?:const|let|var)\s/.test(line),
      );
      if (risk) this.flag(risk, where);
      for (const [category, pattern] of blocked) if (pattern.test(line)) this.flag(category, where);
      if (hasTranscript(line)) this.flag('transcript', where);
      if (hasUnseparatedRegistrationNumber(line) || hasCardNumber(line)) this.flag('identity', where);
      if (!reviewed)
        for (const [category, pattern] of review)
          if (pattern.test(line)) this.flag(category, where, 'REVIEW');
    }
  }

  identity(name: string, email: string, location: string): void {
    this.text(name, location);
    const match = /^[^@\s]+@([^@\s]+)$/.exec(email);
    const webCommit =
      location.toLowerCase().endsWith('committer') && /^noreply@github\.com$/i.test(email);
    if (!webCommit && (!match || !this.allowedEmail(match[1]!, true)))
      this.flag('git-email', location);
    if (this.terms.some((term) => normalize(email).includes(term)))
      this.flag('local-identifier', location);
  }

  file(path: string, oid: string, revision: string): string {
    this.report.files++;
    const location = revision + '/path#' + shortHash(path);
    this.text(path, location);
    if (
      /(?:^|\/)(?:\.env(?:\..+)?|id_(?:rsa|ed25519)|credentials\.json|dispatcher-privacy\.json|[^/]+\.(?:pem|p12|pfx|key))$/i.test(
        path,
      ) &&
      !/(?:^|\/)\.env\.(?:example|sample|template)$/i.test(path)
    )
      this.flag('private-file', location);
    if (
      /^(?:logs?|tmp|backups?)\/|(?:^|\/)(?:\.dispatcher|\.ai-harness|\.claude|\.codex|node_modules|coverage|raw-probes)(?:\/|$)|(?:\.log|\.bak|\.tmp|\.sqlite|\.zip|\.orig|\.swp|\.DS_Store|~)$|(?:^|\/)(?:prompts?|transcript|chat-history)(?:[._-][^/]*)?\.(?:md|txt|jsonl?|csv|html?)$/i.test(
        path,
      ) &&
      !this.policy.reviewedBlobs.includes(oid)
    )
      this.flag('artifact', location, 'REVIEW');
    return location;
  }
}

export function privacyFailure(message: string): DispatcherError {
  return new DispatcherError({ code: 'PRIVACY_BLOCKED', message, retryable: false });
}

export function requirePrivacyPass(report: PrivacyReport): void {
  if (report.status !== 'PASS' || report.contextReview !== 'PASS') {
    throw privacyFailure('Privacy check blocked: ' + report.findings.map(formatFinding).join('\n'));
  }
}
