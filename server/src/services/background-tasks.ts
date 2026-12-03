const pending = new Set<Promise<unknown>>();
let stopping = false;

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

export function stopBackgroundTasks(): void {
  stopping = true;
}

export async function drainBackgroundTasks(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}
