import { redactString } from "../logging/redaction";

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const PROVIDER_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const GENERIC_ASSIGNMENT_SECRET_PATTERN =
  /\b((?:[a-zA-Z0-9_.-]*?(?:token|secret|password|passwd|cookie|api[-_]?key|private[-_]?key|credential|auth[-_]?token))\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
const JSON_SECRET_FIELD_PATTERN =
  /("(?:[^"]*(?:token|secret|password|passwd|cookie|api[_-]?key|private[_-]?key|authorization|credential)[^"]*)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;

export function redactTrajectoryText(value: string, maxChars?: number): string {
  const collapsed = value.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  const redacted = redactString(collapsed)
    .replace(PEM_PRIVATE_KEY_PATTERN, "[redacted-private-key]")
    .replace(JSON_SECRET_FIELD_PATTERN, '$1"[redacted]"')
    .replace(BEARER_TOKEN_PATTERN, "$1[redacted]")
    .replace(PROVIDER_TOKEN_PATTERN, "[redacted]")
    .replace(GENERIC_ASSIGNMENT_SECRET_PATTERN, "$1[redacted]");
  if (maxChars !== undefined && redacted.length > maxChars) {
    if (maxChars <= 3) return redacted.slice(0, Math.max(0, maxChars));
    return `${redacted.slice(0, maxChars - 3)}...`;
  }
  return redacted;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const suffix = "...";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const target = maxBytes - suffixBytes;
  const buf = Buffer.from(value, "utf8");
  let end = Math.min(target, buf.length);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`;
}
