import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DispatcherError } from '../models/error.js';

export interface WorkflowLease {
  taskId: string;
  token: string;
  path: string;
}

/** A request lease older than this is stale even if its process id is in use again. */
const REQUEST_LEASE_MAX_MS = 24 * 60 * 60_000;
/** Covers the moment between creating a lock file and writing its owner. */
const UNWRITTEN_GRACE_MS = 30_000;

export class WorkflowLeaseManager {
  private readonly directory: string;
  private readonly project: string;

  constructor(projectRoot: string) {
    const root = resolve(projectRoot);
    this.project = process.platform === 'win32' ? root.toLowerCase() : root;
    this.directory = join(projectRoot, '.ai-harness', 'locks');
  }

  acquire(taskId: string): WorkflowLease {
    if (!/^TASK-[A-Za-z0-9-]+$/.test(taskId)) throw locked(taskId, 'Invalid task id for workflow lease.');
    mkdirSync(this.directory, { recursive: true });
    const path = join(this.directory, `${taskId}.lock`);
    const token = randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ taskId, token, pid: process.pid, acquiredAt: new Date().toISOString() }), 'utf8');
        } finally {
          closeSync(fd);
        }
        return { taskId, token, path };
      } catch (cause) {
        if (!isExistsError(cause)) throw cause;
        const owner = readOwner(path);
        if (owner && processIsAlive(owner.pid)) throw locked(taskId, `Task ${taskId} is already running in process ${owner.pid}.`);
        try {
          unlinkSync(path);
        } catch (unlinkCause) {
          throw locked(taskId, `Stale workflow lease could not be recovered: ${(unlinkCause as Error).message}`);
        }
      }
    }
    throw locked(taskId, `Could not acquire workflow lease for ${taskId}.`);
  }

  /**
   * One running task per project and request. The exclusive file create decides
   * between simultaneous callers, in this process or another.
   */
  acquireRequest(requestHash: string): WorkflowLease {
    mkdirSync(this.directory, { recursive: true });
    const key = createHash('sha256').update(`${this.project}\0${requestHash}`).digest('hex').slice(0, 32);
    const path = join(this.directory, `request-${key}.lock`);
    const token = randomUUID();
    if (tryCreate(path, token)) return { taskId: key, token, path };
    // Only the holder of the reclaim file may remove a stale lease.
    const reclaim = `${path}.reclaim`;
    if (ageMs(reclaim) > UNWRITTEN_GRACE_MS) removeIfPresent(reclaim);
    if (tryCreate(reclaim, token)) {
      try {
        const owner = readOwner(path);
        const stale = owner
          ? !processIsAlive(owner.pid) || ageMs(path) > REQUEST_LEASE_MAX_MS
          : ageMs(path) > UNWRITTEN_GRACE_MS;
        if (stale) removeIfPresent(path);
        if (tryCreate(path, token)) return { taskId: key, token, path };
      } finally {
        removeIfPresent(reclaim);
      }
    }
    throw new DispatcherError({ code: 'DUPLICATE_TASK', message: `The same request is already running for this project. If it is not, delete ${path}`, retryable: false });
  }

  /** True while a live process holds the lease. */
  isHeld(taskId: string): boolean {
    const owner = readOwner(join(this.directory, `${taskId}.lock`));
    return Boolean(owner && processIsAlive(owner.pid));
  }

  release(lease: WorkflowLease): void {
    const owner = readOwner(lease.path);
    if (!owner || owner.token !== lease.token) return;
    try {
      unlinkSync(lease.path);
    } catch (cause) {
      if (!isMissingError(cause)) throw cause;
    }
  }
}

function tryCreate(path: string, token: string): boolean {
  try {
    writeFileSync(path, JSON.stringify({ token, pid: process.pid, acquiredAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return true;
  } catch (cause) {
    if (isExistsError(cause)) return false;
    throw cause;
  }
}

/** Zero when the file does not exist. */
function ageMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (cause) {
    if (!isMissingError(cause)) throw cause;
  }
}

function readOwner(path: string): { token: string; pid: number } | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    return typeof value['token'] === 'string' && typeof value['pid'] === 'number'
      ? { token: value['token'], pid: value['pid'] }
      : undefined;
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isExistsError(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException).code === 'EEXIST';
}

function isMissingError(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException).code === 'ENOENT';
}

function locked(taskId: string, message: string): DispatcherError {
  return new DispatcherError({ code: 'REPOSITORY_LOCKED', message, taskId, retryable: true });
}
