export const REPORTING_PRIVACY_POLICY_URL =
  'https://github.com/usrivastava92/gtv-desktop-remote/blob/main/PRIVACY.md';
export type ErrorProcess = 'main' | 'preload' | 'renderer';
export type ErrorCategory =
  | 'Error'
  | 'TypeError'
  | 'RangeError'
  | 'ReferenceError'
  | 'SyntaxError'
  | 'URIError'
  | 'EvalError'
  | 'RendererExit';
export interface SafeFrame {
  filename: string;
  lineno: number;
  colno: number;
}
export type ExitReason =
  'abnormal-exit' | 'crashed' | 'oom' | 'launch-failed' | 'integrity-failure' | 'memory-eviction';
export interface SafeError {
  category: ErrorCategory;
  process: ErrorProcess;
  frames: SafeFrame[];
  exitReason?: ExitReason;
}
const categories: Record<string, true | undefined> = {
  Error: true,
  TypeError: true,
  RangeError: true,
  ReferenceError: true,
  SyntaxError: true,
  URIError: true,
  EvalError: true,
  RendererExit: true,
};
// Only reviewed emitted application basenames; never return a directory or arbitrary stack text.
const files: Record<string, true | undefined> = {
  'main.js': true,
  'preload.js': true,
  'App.js': true,
  'main.ts': true,
  'preload.ts': true,
  'App.tsx': true,
  'tvAdapter.ts': true,
  'preferences.ts': true,
  'renderer.js': true,
};
function filename(value: string): string | null {
  if (value.length > 512) return null;
  const name = value.split(/[\\/]/).pop() ?? '';
  if (Object.hasOwn(files, name)) return `app:///${name}`;
  if (/^index-[A-Za-z0-9_-]{1,32}\.js$/.test(name)) return 'app:///renderer.js';
  return null;
}
function isCategory(value: unknown): value is ErrorCategory {
  return typeof value === 'string' && Object.hasOwn(categories, value);
}
function isProcess(value: unknown): value is ErrorProcess {
  return value === 'main' || value === 'preload' || value === 'renderer';
}
function isExitReason(value: unknown): value is ExitReason {
  return (
    typeof value === 'string' &&
    [
      'abnormal-exit',
      'crashed',
      'oom',
      'launch-failed',
      'integrity-failure',
      'memory-eviction',
    ].includes(value)
  );
}
export function validateSafeError(input: unknown): SafeError | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !('category' in input) ||
    !('process' in input) ||
    !('frames' in input)
  )
    return null;
  const { category, process, frames: rawFrames } = input;
  const rawExitReason = 'exitReason' in input ? input.exitReason : undefined;
  if (!isCategory(category) || !isProcess(process) || !Array.isArray(rawFrames)) return null;
  const candidates: unknown[] = rawFrames;
  const frames: SafeFrame[] = [];
  for (const frame of candidates.slice(0, 8)) {
    if (
      !frame ||
      typeof frame !== 'object' ||
      !('filename' in frame) ||
      typeof frame.filename !== 'string' ||
      !('lineno' in frame) ||
      !('colno' in frame)
    )
      continue;
    const name = filename(frame.filename);
    const { lineno, colno } = frame;
    if (
      name &&
      typeof lineno === 'number' &&
      Number.isSafeInteger(lineno) &&
      lineno > 0 &&
      lineno < 1000000 &&
      typeof colno === 'number' &&
      Number.isSafeInteger(colno) &&
      colno >= 0 &&
      colno < 1000000
    ) {
      frames.push({ filename: name, lineno, colno });
    }
  }
  const exitReason =
    category === 'RendererExit' && isExitReason(rawExitReason) ? rawExitReason : undefined;
  return { category, process, frames, ...(exitReason ? { exitReason } : {}) };
}
export function sanitizeError(error: unknown, process: ErrorProcess): SafeError {
  let category: ErrorCategory = 'Error';
  const frames: SafeFrame[] = [];
  try {
    if (error instanceof Error) {
      if (Object.hasOwn(categories, error.name)) category = error.name as ErrorCategory;
      // Skip the first line, which contains arbitrary exception messages.
      for (const line of (error.stack ?? '').slice(0, 8192).split('\n').slice(1, 25)) {
        const match = /(?:\(|\s)([^\s()]+):(\d+):(\d+)\)?$/.exec(line);
        const source = match?.[1];
        const name = source ? filename(source) : null;
        if (match && name) {
          const lineno = Number(match[2]);
          const colno = Number(match[3]);
          if (
            Number.isSafeInteger(lineno) &&
            lineno > 0 &&
            lineno < 1000000 &&
            Number.isSafeInteger(colno) &&
            colno >= 0 &&
            colno < 1000000
          ) {
            frames.push({ filename: name, lineno, colno });
            if (frames.length === 8) break;
          }
        }
      }
    }
  } catch {
    /* Hostile exception getters are not application failures. */
  }
  // JS stacks are newest first; retain the newest approved eight, then use
  // Sentry's oldest-to-newest order exactly once at this raw-error boundary.
  frames.reverse();
  return (
    validateSafeError({ category, process, frames }) ?? { category: 'Error', process, frames: [] }
  );
}
