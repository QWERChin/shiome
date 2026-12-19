import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    const err = new Error(reason.message);
    err.name = 'AbortError';
    return err;
  }
  const message =
    typeof reason === 'string' && reason.trim().length > 0
      ? reason
      : 'Refresh aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

export async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
  ignoreCancel = false,
): Promise<void> {
  if (!ignoreCancel) {
    throwIfAborted(signal);
  }
  if (ms <= 0) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };

    const timer = setTimeout(() => {
      if (signal && !ignoreCancel) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    if (signal && !ignoreCancel) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(createAbortError(signal));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function hangUntilAborted(
  signal?: AbortSignal,
  ignoreCancel = false,
): Promise<never> {
  if (!ignoreCancel) {
    throwIfAborted(signal);
  }
  return await new Promise<never>((_resolve, reject) => {
    // Keep event loop alive intentionally while hanging.
    const keepAlive = setInterval(() => {
      // no-op
    }, 60_000);

    if (signal && !ignoreCancel) {
      const onAbort = (): void => {
        clearInterval(keepAlive);
        reject(createAbortError(signal));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function writeFileAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function sanitizePathSegment(raw: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) {
    return raw;
  }
  const safePrefix = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'item';
  const digest = crypto
    .createHash('sha256')
    .update(raw)
    .digest('hex')
    .slice(0, 12);
  return `${safePrefix}_${digest}`;
}
