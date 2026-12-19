# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
ARG TARGETARCH
ARG WORKERD_VERSION=1.20261216.1
ARG WORKERD_AMD64=c063137f77f8e30b60974d3aebd09591de3cfc5c9b136b3a9858891b7d009dbc
ARG WORKERD_ARM64=65a62b657cdd21284a288a5ab14f7a54666024b1f18618de1814133a5f120c47
ARG CADDY_VERSION=2.11.9
ARG CADDY_AMD64=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb
ARG CADDY_ARM64=5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165
WORKDIR /build
RUN node --input-type=module <<'JS'
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const { TARGETARCH: arch, WORKERD_VERSION: w, CADDY_VERSION: c } = process.env;
if (!['amd64', 'arm64'].includes(arch)) throw new Error(arch);
const pkg = 'workerd-linux-' + (arch === 'amd64' ? '64' : 'arm64');
for (const [name, url] of [
  ['WORKERD', `https://registry.npmjs.org/@cloudflare/${pkg}/-/${pkg}-${w}.tgz`],
  ['CADDY', `https://github.com/caddyserver/caddy/releases/download/v${c}/caddy_${c}_linux_${arch}.tar.gz`],
]) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(name + ' HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== process.env[name + '_' + arch.toUpperCase()])
    throw new Error(name + ' SHA-256 mismatch');
  writeFileSync(name + '.tgz', bytes);
}
JS
RUN tar xzf WORKERD.tgz --strip-components=2 package/bin/workerd && tar xzf CADDY.tgz caddy
COPY package.json ./package.json
COPY backend ./backend
COPY deploy/entry ./deploy/entry
RUN npm exec --yes --package=esbuild@0.28.2 -- esbuild deploy/entry/entry.mjs --bundle --platform=neutral --format=esm --define:__ENTRY_BUILD_VERSION__=\"$(node -p "require('./package.json').version")\" --outfile=relay.mjs
COPY scripts/build_pages.mjs scripts/build_web_manifest.mjs ./scripts/
COPY gateway/login_page.mjs ./gateway/
COPY LICENSE ./
COPY docs/THIRD_PARTY_NOTICES.md ./docs/
COPY pages/public ./pages/public
COPY frontend/shell ./frontend/shell
COPY web ./web
RUN node scripts/build_pages.mjs && rm dist/pages/_worker.js dist/pages/_routes.json dist/pages/_headers

FROM python:3.13-slim

WORKDIR /app
COPY server.py ./server.py
COPY package.json ./package.json
COPY backend ./backend
COPY LICENSE docs/THIRD_PARTY_NOTICES.md ./
COPY web ./web
COPY frontend/locales/en ./frontend/locales/en
COPY --from=build --chmod=755 /build/workerd /build/caddy /usr/local/bin/
COPY --from=build /build/dist/pages ./dist/pages
COPY deploy/entry ./entry
COPY --from=build /build/relay.mjs ./entry/entry.mjs
COPY --chmod=755 deploy/entry/codiscuss-entry /usr/local/bin/
RUN useradd --create-home discuss && mkdir /data && chown discuss:discuss /data
USER discuss
ENV HOST=0.0.0.0 PORT=8765 DATABASE_PATH=/data/discuss.sqlite3 PYTHONUNBUFFERED=1
EXPOSE 8080 8081 8443 8765
VOLUME ["/data"]
CMD ["sh", "entry/start.sh"]
