/**
 * Runs a PDF job in a short-lived child process. Photo decoding makes hundreds
 * of thousands of small allocations, and the C allocator keeps that memory
 * once it is fragmented, even after a worker thread ends; a process gives all
 * of it back when it exits, so the server's memory is the same after a job as
 * before (see the memory notes in docs/REFERENCE.md). The child is stopped when
 * it grows past a memory budget or takes too long, and jobs run one at a time
 * with PDF reading, so a huge scan or a decompression bomb cannot take the
 * server down.
 */
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { oneAtATime } from '../heavy.js';
import type { InputFile, OpResult } from './edit.js';
import type { PdfJob } from './ops.js';
import { PdfOpError } from './pages.js';

export { PdfOpError } from './pages.js';

const MiB = 1024 * 1024;

export interface RunOptions {
  /** Most the child process may use (default 900 MB). */
  maxMemoryBytes?: number;
  /** Default 150 s (about 60 photos): inside claude.ai's 240 s per tool call, with time left to fetch and store the files. */
  timeoutMs?: number;
}

const WATCH_INTERVAL_MS = 50;

type ChildMessage = { type: 'done'; result: OpResult } | { type: 'failed'; message: string; user: boolean };

/** Runs the job; a PdfOpError carries a message meant for the user. */
export function runPdfJob(job: PdfJob, inputs: InputFile[], opts: RunOptions = {}): Promise<OpResult> {
  return oneAtATime(() => runInChild(job, inputs, opts));
}

/** Resident memory of a process from /proc (Linux); undefined elsewhere, where only the time limit applies. */
function rssOf(pid: number): number | undefined {
  try {
    const kb = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    return kb ? Number(kb) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

function runInChild(job: PdfJob, inputs: InputFile[], opts: RunOptions): Promise<OpResult> {
  const maxMemory = opts.maxMemoryBytes ?? 900 * MiB;
  const timeoutMs = opts.timeoutMs ?? 150_000;
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./child.js', import.meta.url)), [], {
      // Typed arrays cross as they are (structured clone), not as JSON.
      serialization: 'advanced',
      // The server's own flags (a small young generation) would slow the heavy work; the heap gets a cap.
      execArgv: ['--max-old-space-size=1024', '--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      outcome();
    };
    const fail = (message: string) => settle(() => reject(new PdfOpError(message)));
    const watch = setInterval(() => {
      const rss = child.pid ? rssOf(child.pid) : undefined;
      if (rss !== undefined && rss > maxMemory) fail('This needs more memory than the server allows for one PDF job (the files are very large, or a PDF is malformed): try fewer or smaller files.');
    }, WATCH_INTERVAL_MS);
    const timer = setTimeout(() => fail(`This took longer than ${timeoutMs / 1000} s, so it was stopped: try fewer files or pages at a time.`), timeoutMs);
    child.on('message', (message: ChildMessage) => {
      if (message.type === 'done') settle(() => resolve(message.result));
      else settle(() => reject(message.user ? new PdfOpError(message.message) : new Error(message.message)));
    });
    child.on('error', (err) => fail(`The PDF job could not start (${err.message}).`));
    child.on('exit', (code, signal) =>
      fail(signal === 'SIGKILL' || code === 134 ? 'This needs more memory than the server allows for one PDF job: try fewer or smaller files.' : `The PDF job stopped unexpectedly (exit code ${code ?? signal}).`),
    );
    child.send({ job, inputs }, (err) => {
      if (err) fail(`The PDF job could not start (${err.message}).`);
    });
  });
}
