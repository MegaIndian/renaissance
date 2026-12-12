/**
 * Takes secrets out of error-log text before it is shown, copied, sent to the hub or stored there:
 * a Jellyfin token in a stream URL (`api_key=`, `ApiKey=`), a header (`X-Emby-Token: …`,
 * `Authorization: Bearer …`, `Token="…"` in a MediaBrowser header), a JSON field
 * (`"AccessToken":"…"`), a URL-encoded pair (`api_key%3D…`), a password in a URL, and anything
 * shaped like a JWT. The name stays so the row still says what was there; the value is replaced.
 * Every pattern is linear in the length of the text.
 */

export const REDACTED = '[redacted]';

/** A field or parameter name whose value is secret: the name ends with one of these. */
const SECRET_NAME = /(?:token|api[-_]?key|password|passwd|secret|cookie|authori[sz]ation)$/i;

/** An object key whose value is dropped whatever it holds. */
const SECRET_FIELD = /token|api[-_]?key|password|passwd|secret|cookie|authori[sz]ation/i;

/**
 * A name, an optional closing quote (JSON, escaped JSON), then `=`, `:` or a URL-encoded `=`. The
 * lookbehind starts a name only at the beginning of a word, so a long word is read once.
 */
const PAIR = /(?<![\w-])([\w-]+)(\\?["'])?(\s*[:=]\s*|%3[dD])/g;

const JWT = /(?<![\w-])eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]+/g;

/** `scheme://user:password@host`: the part before `@`. */
const USERINFO = /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/)[^\s/@?#]+@/gi;

/** `Bearer abc`, `Basic abc` anywhere in the text. */
const SCHEME_TOKEN = /(?<![\w-])(Bearer|Basic)\s+[\w.~+/-]+=*/gi;

/** Characters that end an unquoted value. */
const VALUE_END = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '"',
  "'",
  '&',
  '#',
  ',',
  ';',
  '}',
  ')',
  '<',
  '>',
  '\\',
]);

/** Where a value starting at `start` ends; `start` itself when there is nothing to hide. */
function valueEnd(text: string, start: number): number {
  const quote = text.startsWith('\\"', start)
    ? '\\"'
    : text[start] === '"' || text[start] === "'"
      ? text[start]!
      : '';
  if (quote) {
    const close = text.indexOf(quote, start + quote.length);
    return close === -1 ? text.length : close + quote.length;
  }
  let i = start;
  while (i < text.length && !VALUE_END.has(text[i]!)) {
    // A URL-encoded value ends at an encoded `&` or quote.
    if (text[i] === '%' && /^%(?:26|22|27|2[cC])/.test(text.slice(i, i + 3))) break;
    i += 1;
  }
  return i;
}

/** The text with every token, key, password and JWT-looking value replaced by `[redacted]`. */
export function redactText(text: string): string {
  if (!text) return text;
  const plain = text
    .replace(JWT, REDACTED)
    .replace(USERINFO, `$1${REDACTED}@`)
    .replace(SCHEME_TOKEN, `$1 ${REDACTED}`);
  let out = '';
  let last = 0;
  PAIR.lastIndex = 0;
  for (let m = PAIR.exec(plain); m; m = PAIR.exec(plain)) {
    if (!SECRET_NAME.test(m[1]!)) continue;
    const start = m.index + m[0].length;
    // `Authorization: MediaBrowser Client="…", Token="…"`: the scheme stays, its Token pair is
    // the next match. `Bearer …` was already replaced above.
    const rest = plain.slice(start, start + 24);
    if (/^(?:MediaBrowser|Emby|Bearer|Basic)\s/i.test(rest)) continue;
    if (rest.startsWith(REDACTED)) continue;
    const end = valueEnd(plain, start);
    if (end === start) continue;
    const quoted = /^(?:\\"|["'])/.exec(plain.slice(start, start + 2))?.[0] ?? '';
    out += plain.slice(last, start) + quoted + REDACTED + quoted;
    last = end;
    PAIR.lastIndex = end;
  }
  return out + plain.slice(last);
}

/** A value with secrets taken out: secret-named fields replaced, strings redacted, to any depth. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] =
      SECRET_FIELD.test(key) && v != null && v !== '' ? REDACTED : redactValue(v, depth + 1);
  }
  return out;
}

/** An error-log row or entry with its message and detail redacted; other fields kept as they are. */
export function redactLogRow<
  T extends { message: string; detail?: Record<string, unknown> | undefined },
>(row: T): T {
  return {
    ...row,
    message: redactText(row.message),
    ...(row.detail ? { detail: redactValue(row.detail) as Record<string, unknown> } : {}),
  };
}
