/** The slice of pino the hub modules use, so tests can pass a recorder. */
export interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** Collects log lines; `--dry-run` prints them, tests assert on them. */
export function recordingLogger(sink?: (line: string) => void): Logger & { lines: string[] } {
  const lines: string[] = [];
  const push = (level: string, obj: Record<string, unknown>, msg: string): void => {
    const line = `${level} ${msg} ${JSON.stringify(obj)}`;
    lines.push(line);
    sink?.(line);
  };
  return {
    lines,
    info: (o, m) => push('info', o, m),
    warn: (o, m) => push('warn', o, m),
    error: (o, m) => push('error', o, m),
  };
}

/**
 * The hub's logger that also writes every warning and error to the error log, so they can be read
 * in the player's Settings next to the player's own. The sink never throws into the caller.
 */
export function teeLogger(
  base: Logger,
  sink: (level: 'warn' | 'error', obj: Record<string, unknown>, msg: string) => void,
): Logger {
  const safe = (level: 'warn' | 'error', obj: Record<string, unknown>, msg: string): void => {
    try {
      sink(level, obj, msg);
    } catch {
      /* the log is best effort */
    }
  };
  return {
    info: (o, m) => base.info(o, m),
    warn: (o, m) => {
      base.warn(o, m);
      safe('warn', o, m);
    },
    error: (o, m) => {
      base.error(o, m);
      safe('error', o, m);
    },
  };
}
