/** Detached process of one AI software update job: `node agent_software_job.mjs HOME JOB_ID`. */
import { run_update_job, wait_for_idle } from './agent_software.mjs';

const [home, job_id, waiting] = process.argv.slice(2);
try { if (waiting) await wait_for_idle(home, waiting, job_id); else await run_update_job(home, job_id); }
catch { process.exitCode = 1; }
