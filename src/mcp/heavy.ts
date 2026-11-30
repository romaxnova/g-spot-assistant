/**
 * One heavy file job at a time (reading a PDF's text, building or changing a
 * PDF): each runs in its own worker thread with a memory budget, and running
 * them one after another keeps the sum of those budgets inside the container.
 */
let queue: Promise<unknown> = Promise.resolve();

export function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}
