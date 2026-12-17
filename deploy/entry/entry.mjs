import site from '../../backend/worker.mjs';
export { MachineRelay } from '../../backend/updates.mjs';

const BIND_SECONDS = 3600;
const now = () => Math.floor(Date.now() / 1000);
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

// The shared Worker reads a code before consuming it in a batch. Serialize issuing
// and consuming on this single-instance entry, including concurrent HTTP requests.
let binding = Promise.resolve();
function exclusive(operation) {
  const current = binding.then(operation);
  binding = current.then(() => {}, () => {});
  return current;
}

async function issue_link({ DB, PUBLIC_URL }) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  await DB.prepare('INSERT OR REPLACE INTO admin_setup (id,token_hash,created_at) VALUES (1,?,?)')
    .bind(hex(new Uint8Array(digest)), now()).run();
  return Response.json({ code: PUBLIC_URL + '/#codiscuss-bind=' + token }, { headers: { 'Cache-Control': 'no-store' } });
}

/** Separate loopback socket. Never dispatch these operations based on a forwarded header. */
export const management = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/status') {
      return Response.json(await env.DB.prepare('SELECT count(*) AS computers FROM local_machines').first());
    }
    if (request.method === 'POST' && path === '/init') {
      const statements = await request.json();
      await env.DB.batch(statements.map(sql => env.DB.prepare(sql)));
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && path === '/link') return exclusive(() => issue_link(env));
    return new Response(null, { status: 404 });
  },
};

/** Use only the configured public origin, even behind multiple TLS proxies. */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const forwarded = new Request(env.PUBLIC_URL + url.pathname + url.search, request);
    const assets = { fetch: page => env.ASSETS.fetch(new URL('index.html', page.url).href) };
    const serve = () => site.fetch(forwarded, { ...env, ASSETS: assets });
    if (request.method !== 'POST' || url.pathname.replace(/^\/+|\/+$/g, '') !== 'api/machines') return serve();
    return exclusive(async () => {
      await env.DB.prepare('DELETE FROM admin_setup WHERE created_at <= ?').bind(now() - BIND_SECONDS).run();
      return serve();
    });
  },
};
