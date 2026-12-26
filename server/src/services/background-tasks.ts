import { AsyncLocalStorage } from 'node:async_hooks';

const pending = new Set<Promise<unknown>>();
let stopping = false;

/** One spell of holding the leader lock (services/leader-lock.ts). */
interface LeaderTerm { ended: boolean }
let leaderTerm: LeaderTerm | null = null;
const taskTerm = new AsyncLocalStorage<LeaderTerm | null>();

/** Keep a task's database resources alive until all of its work has settled. */
export function trackBackgroundTask<T>(task: Promise<T>): Promise<T> {
  pending.add(task);
  const settled = () => { pending.delete(task); };
  void task.then(settled, settled);
  return task;
}

export function runBackgroundTask(work: () => Promise<void>): Promise<void> {
  if (stopping) return Promise.resolve();
  return trackBackgroundTask(work());
}

export function beginLeaderTerm(): void {
  leaderTerm = { ended: false };
}

export function endLeaderTerm(): void {
  if (leaderTerm) leaderTerm.ended = true;
  leaderTerm = null;
}

/**
 * Run a job only the leader may run. Once leadership is lost another replica
 * runs the same jobs, so this one gets no further database query or
 * transaction, also in the work it started; one already under way finishes.
 *
 * Delivery workers (alerts, email, Logs) use runBackgroundTask instead: each
 * delivery is claimed in the database, so no other replica has it, and one
 * that was sent but not recorded would be sent again.
 */
export function runLeaderTask(work: () => Promise<void>): Promise<void> {
  return taskTerm.run(leaderTerm, () => runBackgroundTask(work));
}

/**
 * Run work that others share or that outlives the job, such as opening a
 * pooled connection or filling a cache: it must not end with the job's term.
 */
export function outsideLeaderTerm<T>(work: () => T): T {
  return taskTerm.run(null, work);
}

/** Refuse database work for a leader's job whose leadership is lost. */
export function assertLeaderTerm(): void {
  if (taskTerm.getStore()?.ended) throw new Error('Leadership was lost while this job ran; its database work is refused');
}

export function stopBackgroundTasks(): void {
  stopping = true;
}

export async function drainBackgroundTasks(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}
