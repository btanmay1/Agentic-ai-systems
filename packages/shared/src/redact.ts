const SECRET_KEY = /^(.*[_-])?(password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key)s?$/i;
const PATTERNS = [
  /\b(sk|pk|rk|apk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(?<=:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g, // the password in a URL
];
export const REDACTED = '[redacted]';

export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.replaceAll(s, REDACTED);
  for (const p of PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

/** Copies a value with secret fields and secret-looking strings removed. */
export function redact<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === 'string') return redactText(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && typeof v === 'string' && v ? REDACTED : redact(v, secrets)]),
    ) as T;
  }
  return value;
}
