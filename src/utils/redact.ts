/**
 * @fileoverview Zero-internal-import leaf module for secret redaction, proxy URL masking,
 * and stderr log hygiene (ANSI & C0 control-character sanitization).
 */

const ANSI_CSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_TWO_BYTE_PATTERN = /\u001b[@-_]/g;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;

/**
 * Masks any embedded password or username-only auth token in a proxy URL
 * (`http://user:***@host:port/`, `http://:***@host:port/`, `http://***@host:port/`).
 */
export function maskProxyUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password !== '') {
      parsed.password = '***';
    } else if (parsed.username !== '') {
      parsed.username = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl
      .replace(/(:\/\/[^/\s:@]*):([^/\s@]+)@([^/\s@]+)/, '$1:***@$3')
      .replace(/(:\/\/)([^/\s:@]+)@([^/\s@]+)/, '$1***@$3')
      .replace(/^([^/\s:@]*):([^/\s@]+)@([^/\s@]+)$/, '$1:***@$3')
      .replace(/^([^/\s:@]+)@([^/\s@]+)$/, '***@$2');
  }
}

/**
 * Redacts embedded URL credentials, proxy passwords/tokens, `Cookie`/`Set-Cookie` and
 * `Authorization`/`Proxy-Authorization` headers (raw & JSON), OAuth `?code=` parameters,
 * Allegro session/CSRF tokens (`_ui_key`, `wdctx`, `_cmuid`, `SFMyNTY.*`), and OAuth/JWT tokens.
 */
export function redactSensitiveText(text: string, proxyUrl?: string): string {
  let sanitized = text;

  const trimmedProxy = proxyUrl?.trim();
  if (trimmedProxy) {
    const masked = maskProxyUrl(trimmedProxy);
    if (sanitized.includes(trimmedProxy)) {
      sanitized = sanitized.split(trimmedProxy).join(masked);
    }

    try {
      const parsedProxy = new URL(trimmedProxy);
      const rawSecret = parsedProxy.password !== '' ? parsedProxy.password : parsedProxy.username;
      if (rawSecret) {
        const candidates = new Set<string>([rawSecret]);
        try {
          candidates.add(decodeURIComponent(rawSecret));
        } catch {
          // Ignore malformed percent-encoding
        }
        const sortedCandidates = [...candidates].sort((a, b) => b.length - a.length);
        for (const secret of sortedCandidates) {
          if (secret.length >= 3 && sanitized.includes(secret)) {
            sanitized = sanitized.split(secret).join('***');
          }
        }
      }
    } catch {
      // Fallback generic redaction below
    }
  }

  return sanitized
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@?#]*):([^/\s@?#]+)@([^/\s@?#]+)/gi, '$1:***@$3')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+)@([^/\s@?#]+)/gi, '$1***@$3')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(
      /\b(proxy-authorization|authorization)\s*:\s*(?:(?:Bearer|Basic|Digest)\s+[^\s;"',}]+|[^\r\n;"',}]+)/gi,
      '$1: ***'
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/"(set-cookie|cookie|authorization|proxy-authorization)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"***"')
    .replace(/([?&]code=)[^&\s"'#]+/gi, '$1***')
    .replace(/(_ui_key=|wdctx=|_cmuid=)[^;\s"']+/gi, '$1***')
    .replace(/"(_ui_key|wdctx|_cmuid)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"***"')
    .replace(/(x-csrf-token|csrf-token|_csrf_token)(["']?\s*[:=]\s*["']?)([^;\s"',}]+)/gi, '$1$2***')
    .replace(/SFMyNTY\.[A-Za-z0-9_+=/.-]+/g, 'SFMyNTY.***')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)=[^&\s;"']+/gi,
      '$1=***'
    )
    .replace(
      /"(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)"\s*:\s*"(?:\\.|[^"\\])*"/gi,
      '"$1":"***"'
    )
    .replace(/eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, 'eyJ***.***');
}

/**
 * Strips ANSI escape sequences, redacts sensitive secrets while line boundaries are intact,
 * and replaces C0 control characters and DEL (`\r`, `\n`, `\t`, etc.) with spaces to prevent log injection.
 */
export function sanitizeLogText(text: string): string {
  const withoutAnsi = text
    .replace(ANSI_CSI_PATTERN, ' ')
    .replace(ANSI_OSC_PATTERN, ' ')
    .replace(ANSI_TWO_BYTE_PATTERN, ' ');
  const redacted = redactSensitiveText(withoutAnsi);
  return redacted.replace(CONTROL_CHARS_PATTERN, ' ');
}
