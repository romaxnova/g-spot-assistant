/**
 * Child process entry for PDF jobs (started by run.ts): receives one job and
 * its files, runs it, sends the result back and exits, which hands every byte
 * it used back to the system.
 */
import type { InputFile } from './edit.js';
import { runJob, type PdfJob } from './ops.js';
import { PdfOpError } from './pages.js';

if (!process.send) throw new Error('the PDF child must be started with an IPC channel');

const reply = (message: unknown) =>
  new Promise<void>((resolve) => {
    process.send!(message, undefined, {}, () => resolve());
  });

process.once('message', async (message: { job: PdfJob; inputs: InputFile[] }) => {
  try {
    const result = await runJob(message.job, message.inputs);
    await reply({ type: 'done', result });
  } catch (err) {
    await reply({ type: 'failed', message: err instanceof Error ? err.message : String(err), user: err instanceof PdfOpError });
  }
  process.exit(0);
});
