// Private stdio child of DiscussionServer. Keep the pipe responsive even when
// discovery or a filesystem scan blocks one worker. No listener or disk queue.
import { createInterface } from 'node:readline';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

if (isMainThread) {
  const workers = new Map();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('close', () => process.exit(0));
  for await (const line of input) {
    const request = JSON.parse(line);
    const command = request.args[0];
    const lane = command === 'workflows' ? 'settings' : command;
    if (!['settings', 'storage', 'room-daemons', 'agent-software'].includes(lane)) process.exit(1);
    if (!workers.has(lane)) {
      const worker = new Worker(new URL(import.meta.url), { stdout: true, stderr: true });
      // Only framed replies belong on stdout. Never mix diagnostics into another request.
      worker.stdout.resume();
      worker.stderr.resume();
      worker.on('message', reply => process.stdout.write(JSON.stringify(reply) + '\n'));
      worker.on('exit', () => process.exit(1));
      workers.set(lane, worker);
    }
    workers.get(lane).postMessage(request);
  }
} else {
  const { launch_main, launch_failure } = await import('./discussion_launch.mjs');
  let queue = Promise.resolve();
  parentPort.on('message', ({ id, args, input }) => {
    queue = queue.then(async () => {
      try {
        // A separate refresh/install command may have changed the npm prefix
        // or disk cache since the last list. Keep the CLI's per-call view.
        if (args[0] === 'agent-software') (await import('./agent_software.mjs')).reset_software_caches();
        const result = await launch_main(args, input, true);
        parentPort.postMessage({ id, stdout: JSON.stringify(result) });
      } catch (error) {
        parentPort.postMessage({ id, stderr: launch_failure(args, error) });
      }
    });
  });
}
