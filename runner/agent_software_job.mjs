/** Detached process of one AI software update job: `node agent_software_job.mjs HOME JOB_ID`. */
import { run_update_job } from './agent_software.mjs';

const [home, job_id] = process.argv.slice(2);
try { await run_update_job(home, job_id); }
catch { process.exitCode = 1; }
