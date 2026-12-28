/* global process */
// 개인정보·비밀값 마스킹 공용 조각 (의존성 없음, Node 18+).
// 프로젝트마다 이 파일을 그대로 복사해 쓴다(lib/pii-guard.mjs). 고칠 때는 원본을 고치고 다시 복사한다.
import { createHmac } from 'node:crypto';

const RULES = [
  // [이름, 정규식, 바꿀 값]
  ['telegram_token', /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[텔레그램토큰]'],
  ['bearer', /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [토큰]'],
  ['api_key', /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[키]'],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[JWT]'],
  ['rrn', /\b\d{6}[- ]?[1-8]\d{6}\b/g, '[주민번호]'],
  ['phone', /(?<![\d-])(?:\+82[- ]?)?0?1[016789][- .]?\d{3,4}[- .]?\d{4}(?![\d-])/g, '[전화]'],
  ['landline', /(?<![\d-])0(?:2|[3-6][1-5])[- .]\d{3,4}[- .]\d{4}(?![\d-])/g, '[전화]'],
  ['email', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[이메일]'],
  ['card', /(?<![\d-])\d{4}[- ]\d{4}[- ]\d{4}[- ]\d{4}(?![\d-])/g, '[카드]'],
  ['account', /(?<![\d-])\d{8}-\d{2}(?![\d-])/g, '[계좌]'],
];

// 주소에 실려 나가는 비밀값 이름(쿼리 문자열)
const SECRET_PARAMS = /([?&](?:service_?key|api_?key|key|token|access_token|appkey|app_?secret|secret|password|pwd|crtfc_key|authkey|auth)=)[^&\s"'<>]+/gi;

/** 문자열에서 개인정보·비밀값 형식을 가린다. 문자열이 아니면 JSON 으로 바꾼 뒤 가린다. */
export function maskText(value) {
  let s = typeof value === 'string' ? value : safeJson(value);
  s = s.replace(SECRET_PARAMS, '$1[가림]');
  for (const [, re, to] of RULES) s = s.replace(re, to);
  return s;
}

/** 가려야 할 형식이 있는지 이름 목록으로 알려 준다(값은 돌려주지 않는다). */
export function detect(value) {
  const s = typeof value === 'string' ? value : safeJson(value);
  const found = [];
  if (new RegExp(SECRET_PARAMS.source, 'i').test(s)) found.push('secret_param');
  for (const [name, re] of RULES) if (new RegExp(re.source, re.flags.replace('g', '')).test(s)) found.push(name);
  return found;
}

/** 식별자를 끝 2자리만 남기고 가린다. 로그에서 "같은 사람인지"만 알아볼 때 쓴다. */
export function maskId(id) {
  const s = String(id ?? '');
  if (s.length <= 2) return '**';
  return '*'.repeat(Math.min(s.length - 2, 6)) + s.slice(-2);
}

/** 식별자를 되돌릴 수 없는 값으로 바꾼다. key 가 없으면 예외(평문 해시는 추측에 약하다). */
export function hmacId(id, key, length = 16) {
  if (!key || String(key).length < 16) throw new Error('hmacId: 16자 이상의 키가 필요합니다');
  return createHmac('sha256', String(key)).update(String(id)).digest('hex').slice(0, length);
}

/** Error 를 로그용 한 줄로. 메시지를 가리고 스택은 첫 줄만 남긴다. */
export function maskError(err) {
  if (!err) return '';
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return maskText(msg).slice(0, 500);
}

function safeJson(v) {
  try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
}

// CLI: 표준 입력을 가려서 표준 출력으로. `node guard.mjs --detect` 는 형식 이름만 JSON 으로.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()) && process.argv.includes('--cli')) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    process.stdout.write(process.argv.includes('--detect') ? JSON.stringify(detect(buf)) : maskText(buf));
  });
}
