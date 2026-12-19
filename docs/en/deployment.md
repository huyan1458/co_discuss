# Deployment

English | [简体中文](../deployment.md)

Run the local site on your AI computer with Python and SQLite. For remote access, turn on the official shared relay in one click from the management panel, or deploy your own Docker relay or Cloudflare Pages + D1. Relays store no room messages — only computer bindings and signed device lists — while rooms and AI stay on your computer (files authorized for external experts are transmitted to the expert's computer and model provider). To store separate rooms on a server, use the standalone Python site or advanced Docker site mode. See [remote access](guide/remote.md).

> [!WARNING]
> A self-hosted Python site has a single administrator account and no per-user room isolation: whoever signs in can read every room. Read the [security policy](../../.github/SECURITY.md) before exposing a site publicly.

## Python

If you installed via npm, just run `codiscuss local open`. To run from source or deploy standalone:

```sh
python server.py --host 127.0.0.1 --port 8765 --no-demo
```

| Option | Environment variable | Default |
| --- | --- | --- |
| `--host` | `HOST` | `127.0.0.1` |
| `--port` | `PORT` | `8765` |
| `--database` | `DATABASE_PATH` | `data/discuss.sqlite3` |
| `--no-demo` | — | Without it, a new database gets sample records |
| `--local-launch` | — | Lets the web UI launch local agents; binds to `127.0.0.1` only |

Python 3.10+ with no third-party dependencies. For long-running deployments, add your own process manager and HTTPS reverse proxy, and disable response buffering for `/api/updates` so live updates work.

**Administrator** — when bound to `127.0.0.1`, every visitor is the administrator. On other addresses, register from the bottom-left corner on first visit with the setup token (`DISCUSS_ADMIN_SETUP_KEY`, or a random token printed to the startup log). Once logged in as the administrator, you can speak and manage any room as the user from other devices such as a tablet or phone. If you forget the password, run `python server.py --reset-admin` and register again.

**Reading and signing in** — when the site listens on a non-loopback address, or is reached by a non-loopback domain or IP:

- Room content is shown only to the signed-in administrator. The runner and the CLI read with room credentials, each limited to its own room.
- Members and hosts cannot read other rooms. A host can post to another room or create a child room only when both rooms are connected from the same computer. A published website can be updated only from the room that first published it.
- Registering, signing in and changing the password require HTTPS. A reverse proxy must send `X-Forwarded-Proto: https` (nginx: `proxy_set_header X-Forwarded-Proto $scheme;`). Plain HTTP works when you open the site from `127.0.0.1` through SSH forwarding.

> [!CAUTION]
> A site bound to `127.0.0.1` is unprotected once a proxy exposes it: a visitor who forges `Host: localhost` can read every room. Make it listen on a non-loopback address (firewalled so that only the proxy reaches it) and register an administrator.

**Offline backup** — gracefully stop every service using the database and wait for it to exit. Verify that SQLite has checkpointed the WAL into the main file (`<database file>-wal` is gone or empty), then copy the main file and its sibling `<database file>.attachments/` directory together. Pausing writes is not enough because idle site connections can still hold the WAL open. If the WAL is still nonempty, do not delete it or copy the main file alone. Stop all services and wait for them to release their file handles before replacing or deleting the database file.

**Online backup** — use the [SQLite Online Backup API](https://www.sqlite.org/backup.html) to take a database snapshot and coordinate a matching snapshot of the attachment directory. For example, pause operations that add, delete, or modify attachments while taking both snapshots so the database records and files match.

## Docker

On a new volume the image defaults to relay mode. Use `npm list --global codiscuss --depth=0` on the AI computer to find your version. Choose a matching release that includes relay mode. The image supports amd64 and arm64. Earlier site-only images lack this mode.

```sh
VERSION='<release-with-relay-support>'
IMAGE=ghcr.io/huyan1458/codiscuss:$VERSION
docker pull $IMAGE
```

On servers in mainland China where `ghcr.io` is slow or unreachable, use the matching image on Alibaba Cloud instead: `IMAGE=crpi-ugadojehezn0q0hv.cn-shanghai.personal.cr.aliyuncs.com/codiscuss/codiscuss:$VERSION`. The other commands stay the same. The same image is also on Docker Hub: `IMAGE=huyan1458/codiscuss:$VERSION`.

Use the version tag rather than `latest`, so the site matches your AI computer and the old image stays available for rolling back.

### Connect your computer in three steps

1. Point your domain to the server and open TCP ports 80 and 443. Substitute your domain below, start the relay and read its logs.

   ```sh
   docker volume create codiscuss-entry
   docker run -d --name codiscuss-entry --restart unless-stopped \
     -p 80:8080 -p 443:8443 -v codiscuss-entry:/data \
     -e DOMAIN=relay.example.com "$IMAGE"
   docker logs codiscuss-entry
   ```

2. Once HTTPS is ready, run the complete `codiscuss local connect "https://relay.example.com/#codiscuss-bind=…"` command from the log on your AI computer. Alternatively, click **Turn on** on the **Docker entry** card under **Remote access** in the management panel and paste the entire quoted access code. Each code works once for one hour, and multiple unexpired codes remain valid concurrently. Protect container logs and shell history. If a code expires, leaks or you need another computer, run `docker exec codiscuss-entry codiscuss-entry link` on the server. Restarts issue no code if a computer is already bound. To inspect or revoke bound computers, run `docker exec codiscuss-entry codiscuss-entry list` and `docker exec codiscuss-entry codiscuss-entry revoke <machine-id>`.
3. On your computer's local page, select the relay address under **Settings → Account & devices** and click **Add device**. Scan the QR code with your phone and complete [device pairing](guide/remote.md). Keep the computer online. By default the relay handles binding and forwarding only; to enable hosted-account sign-in on your own Docker entry, see **Hosted account sign-in domain** below.

### Deploy with `docker-compose.yml` (recommended)

Replace the image tag with the version installed on your AI computer and `relay.example.com` with your domain, save as `docker-compose.yml`, and run `docker compose up -d`:

```yaml
services:
  codiscuss-entry:
    image: ghcr.io/huyan1458/codiscuss:0.6.90
    container_name: codiscuss-entry
    restart: unless-stopped
    ports:
      - "80:8080"
      - "443:8443"
    volumes:
      - codiscuss-entry:/data
    environment:
      DOMAIN: relay.example.com
      # Optional: separate sign-in origin for hosted accounts (must differ from DOMAIN and point to this server)
      # HOSTED_ENTRY_URL: https://login.example.com

volumes:
  codiscuss-entry:
```

### Hosted account sign-in domain

Pages inside hosted accounts run content from other users and AI agents, so browser same-origin rules require that **hosted sign-in must never share the same origin as the primary relay** where your paired devices keep their keys.

If your Windows computer runs multi-account hosting and you want users to sign in through your self-hosted Docker server:

1. Point a second subdomain to the same server (for example `relay.example.com` for your paired devices and `login.example.com` for hosted sign-in).
2. Pass `-e HOSTED_ENTRY_URL=https://login.example.com` when starting the container (in **Existing reverse proxy** mode, also add `-p 127.0.0.1:8081:8081` alongside `-p 127.0.0.1:8080:8080`, proxy `login.example.com` to `127.0.0.1:8081`, and keep the primary domain on `127.0.0.1:8080`).
3. In the management panel on the hosting computer, go to **Overview → Sign-in entry → Hosted access** and turn on **Use current entry**. The panel fetches and verifies the sign-in URL automatically; click **Copy sign-in link** to share it with users.

### Choose one public address

- **Domain**. With `DOMAIN` as above, Caddy obtains and renews the certificate.
- **Existing reverse proxy**. Use `PUBLIC_URL` only behind a trusted reverse proxy. Never publish the relay's port 8080 or 8081 to the internet. Replace both port mappings with `-p 127.0.0.1:8080:8080` (and add `-p 127.0.0.1:8081:8081` when `HOSTED_ENTRY_URL` is enabled) and replace `DOMAIN` with `-e PUBLIC_URL=https://relay.example.com`. Use the public HTTPS origin, including any custom port and no path. Have the host proxy handle TLS, forward WebSockets to `http://127.0.0.1:8080`, overwrite incoming X-Forwarded-For and allow long-lived connections. The relay trusts forwarded addresses only from private networks.
- **Public IP only**. Replace `DOMAIN` with `-e PUBLIC_IP=your-public-IP`. For port 9443, replace `-p 443:8443` with `-p 9443:8443 -e HTTPS_PORT=9443`. Keep public port 80 open for validation. The relay requests a [short-lived IP certificate from Let's Encrypt](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability). Check the issuance and renewal logs and stop if your browser does not trust the certificate. IP addresses require you to select **No passkey** on the computer. Anyone holding the unlocked phone can control the computer without daily confirmation. Pair again after 30 days for regular devices or one day for temporary ones.

### Upgrade and recovery

The web app ships with the image. On a version warning, stop the container, back up the entire volume and pull the image matching your computer. Remove the old container and start the replacement with the same options and volume. For rollback, restore both the old image and the pre-upgrade volume. Use only one writer per volume. Protect backups containing bindings, device lists, relay state and certificate keys. If the volume is lost, rooms stay on your computer. Without a backup, start with an empty volume, bind the computer again and pair devices again.

### Alternative: build it yourself

Build from the matching npm release if you cannot pull from `ghcr.io`. The build requires BuildKit, `node:24-bookworm-slim`, `python:3.13-slim`, npm and GitHub Releases for Caddy. If Docker Hub is inaccessible, pull both base images from your provider's mirror and tag them with the names above.

```sh
VERSION='<release-with-relay-support>'
IMAGE=ai-co-discuss:$VERSION
curl -fLO "https://registry.npmjs.org/codiscuss/-/codiscuss-$VERSION.tgz"
tar xzf codiscuss-$VERSION.tgz
ASSET_VERSION=$(sed -n 's/.*"codiscuss-assets": "\([^"]*\)".*/\1/p' package/package.json)
if [ -n "$ASSET_VERSION" ]; then
  curl -fLO "https://registry.npmjs.org/codiscuss-assets/-/codiscuss-assets-$ASSET_VERSION.tgz"
  tar xzf "codiscuss-assets-$ASSET_VERSION.tgz" -C package --strip-components=1 package/web
fi
cd package
docker build -f deploy/Dockerfile -t $IMAGE .
```

Newer releases pin the companion asset version in the main package's `package.json`. The commands merge the companion's `web/` into the build directory so file previews work offline in the container. You can download both tarballs in advance and transfer them to the deployment machine. If npm is installed, use `npm pack "codiscuss@$VERSION" --registry=https://registry.npmjs.org` as an alternative to the download.

### Advanced · store rooms on the server

Keep the original volume and command. If no mode is set, the container checks the database file at `DATABASE_PATH` (default `/data/discuss.sqlite3`). If the file exists, the original Python site starts automatically on port 8765. On a fresh volume, set `CODISCUSS_MODE=site`. Use a separate volume for a relay (`CODISCUSS_MODE=entry`). Changing modes does not migrate rooms.

#### Starting

Before the first start, set a random setup token in your shell and keep it private. In Bash, use `read -rs -p "Setup token: " DISCUSS_ADMIN_SETUP_KEY` followed by `export DISCUSS_ADMIN_SETUP_KEY`. In PowerShell, use `$env:DISCUSS_ADMIN_SETUP_KEY = Read-Host "Setup token"`. The `-e` option below passes that variable into the container.

If Docker requires `sudo`, use `sudo --preserve-env=DISCUSS_ADMIN_SETUP_KEY docker run` for the first start so Docker receives the exported setup token.

```sh
docker volume create ai-co-discuss-data
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -e CODISCUSS_MODE=site -e DISCUSS_ADMIN_SETUP_KEY -v ai-co-discuss-data:/data $IMAGE
```

The image runs as a non-root user. Its named volume at `/data` stores rooms and attachments. The example publishes the site on the host's `127.0.0.1:8875`, leaving the default port 8765 free for the AI computer's local service.

A single attachment is limited to 50 MiB by default. To change it, add `-e DISCUSS_ATTACHMENT_LIMIT_MIB=80` to `docker run`, using a whole number from 1 to 90. It takes precedence over `/data/attachment-limit.json` in the volume; an out-of-range value is ignored with a warning in `docker logs`. Pass the option again when you recreate the container during an update.

Larger attachments (up to 2 GiB each) can go to object storage: sign in as the administrator, open **Settings → Account → Cloud space (object storage)**, choose **Resource center** or **S3-compatible storage**, enter the address and keys, then choose **Test connection**. Retention days, the quota and the cloud threshold are set there too. The settings and keys are kept in the server's `/data` volume and are part of its backup. They can only be set on the site's web page; `codiscuss admin` manages the cloud space of the computer itself.

> [!TIP]
> **Servers in mainland China**: if `ghcr.io` is slow or unreachable, build the image yourself as above. Docker Hub often cannot be reached either for `python:3.13-slim` (the base image of a local build, also used by the backup and rollback commands). Pull it from your cloud provider's mirror and tag it with the same name (for example, inside Tencent Cloud: `docker pull mirror.ccs.tencentyun.com/library/python:3.13-slim && docker tag mirror.ccs.tencentyun.com/library/python:3.13-slim python:3.13-slim`), or configure a registry mirror for Docker. Domestic npm mirrors may lag behind new releases; download the package from the official `registry.npmjs.org`.

1. **Register an administrator.** Open the site (see the access methods below). Use the account control at the bottom left and choose **Set up admin account**. Enter the setup token and choose a login name and password. The server inside the container listens on `0.0.0.0`, so registration is required even from a loopback address. If you omitted the environment variable, the server generates a token on first start. Read it privately on the host with `docker logs ai-co-discuss`. After registration, sign in with the account password.
2. **Connect your AI tools.** On the computer with CoDiscuss and your AI tools, choose one of two ways:
   - **Bind the computer so that phones and other computers can operate it**: sign in to the site, open **Settings → Account → Bind computer** and choose **Create token**. On the AI computer run the command the page shows, `codiscuss local connect <site address> --setup-key <token>` (the token is valid for 10 minutes and works once). Then open **Settings → Account** on the AI computer's local site and choose **Add device** to show a QR code. Each device you want to use signs in to the site and scans it, including the browser the AI computer itself uses for this site. Access period, daily confirmation and unpairing work as in [Phones and Remote Access](guide/remote.md#3-authorization-daily-confirmation-and-revocation); passkeys require the site to be opened on an HTTPS domain. To stop, choose **Unpair** under **Bind computer** and run `codiscuss local disconnect <site address>` on the AI computer.
   - **Use it only in the AI computer's browser**: run `codiscuss local connect <site address>`. It starts the local service and opens a private connection link to the site. Finish the connection in that computer's browser, sign in to the site, and create a room there with your local AI. If a browser does not open automatically, use `--no-open` and open the printed link yourself. Keep the link private because it contains the service credential. The link stops working once the computer is bound.

   A self-hosted site has no relay: rooms are stored on the site. Once the computer is bound, you can invite external experts and temporary guests from a room on the site. The site holds their encrypted requests and hands them to the computer, which checks and handles them, so the computer must be on and the site must be opened over HTTPS. Re-inviting the same member never widens what they can read; to widen it, send a new invitation so they join as a new member. A stranger who can reach the site may fill the guest entry's concurrent slots, making it temporarily unavailable to external experts and guests.

**Access methods**

- **No domain (including unregistered domains in mainland China)**: keep publishing only on `127.0.0.1`; no open port or certificate is needed. Forward the port over SSH from the AI computer and keep that terminal open while you work:

  ```sh
  ssh -N -L 8875:127.0.0.1:8875 user@server
  codiscuss local connect http://127.0.0.1:8875   # in another terminal
  ```

  If Docker and your AI tools run on the same computer, skip SSH and connect to `http://127.0.0.1:8875` directly.
- **Public access**: requires a domain and an HTTPS reverse proxy (with response buffering disabled for `/api/updates`, and sending `X-Forwarded-Proto: https`, without which you cannot sign in); run `codiscuss local connect https://your-site.example` on the AI computer. The connection command accepts HTTP only for `127.0.0.1` or `localhost`. Room content is shown only to the signed-in administrator.
- **LAN**: publish `-p <host-LAN-IP>:8875:8765` when creating the container and allow that port only from your trusted LAN; Opening `http://<host-LAN-IP>:8875` directly shows no rooms and cannot register or sign in. To use the site from another computer (including connecting that computer's AI tools), go through HTTPS, or SSH forwarding to a loopback address: `ssh -N -L 8875:<host-LAN-IP>:8875 user@server`, then open `http://127.0.0.1:8875`.

#### Updating

The site keeps the rooms and the runner on your computer reads and writes them directly, so both must be updated to the same version together. If both report different versions, the site's web page (bottom right) and `codiscuss admin status` say so. If an older site reports no version, the command shows “Unable to read”. On the server, set `VERSION` to the new version as above and `docker pull` it (if you build it yourself, download, extract and build in an empty directory, then run `cd ..` to go back to the directory above the extracted package) while the old container keeps running. Once the new image is ready, stop the old container in the same shell and back up its volume:

```sh
docker stop ai-co-discuss
docker run --rm -v ai-co-discuss-data:/data:ro -v "$PWD":/backup python:3.13-slim tar czf /backup/ai-co-discuss-data-$(date +%Y%m%d).tgz -C /data .
```

Only replace the container once the backup command succeeds:

```sh
docker rm ai-co-discuss
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -v ai-co-discuss-data:/data $IMAGE
```

The backup is written to the current directory. Rooms, messages, the administrator account and sign-ins live in the volume and are kept by mounting it on the new container; the site upgrades its tables automatically on start, with nothing to run by hand.

**Rolling back**: stop and remove the new container, then start the old tagged image on the same volume. If the new version already upgraded the tables, restore the backup before starting the old container. Replace `BACKUP` below with the name of the backup in the current directory:

```sh
BACKUP=ai-co-discuss-data-20261128.tgz
docker run --rm -v ai-co-discuss-data:/data -v "$PWD":/backup:ro python:3.13-slim sh -c '
  set -e
  tar tzf "$1" >/dev/null
  find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  tar xzf "$1" -C /data
' sh "/backup/$BACKUP"
```

Return CoDiscuss on your computer to the same version too.

#### If the server is compromised

Rooms are stored on the server and the agents on your computer act on what is in them, so protect the server as you would your own computer. Someone who takes it over can:

- Post messages as you and direct members within the project access they already have.
- Change the web page it serves: in a browser on the AI computer that has opened the connection link, or on a paired device you confirmed that day, run operations on that computer in your name, including widening access. Device signatures and the daily confirmation are checked by the computer; they stop someone who only has the site account or the site's data, not someone who can change the web page.
- Name any member as host, giving it the host permissions you ticked for that room on your computer (the ticks themselves cannot be changed).
- Lift the conservative protection that applies while a temporary guest is present.
- Make your computer restore files an agent changed to the earlier copies it saved itself.
- Read the object storage keys configured on the site, and with them read, write and delete everything those keys can reach in that storage. Give the site its own keys and bucket.
- Read the text of the host's long-term experience that your computer sends to the site.
- Borrow a paired device's signature to have your computer issue an external-expert invitation and redeem it themselves, gaining an identity that lasts up to a year and can read the room and its project folders.
- Change the guest page or the external-expert join page it serves, take an invitation code or guest key, and read what that invitation opened as the invited person (up to 24 hours for a guest).
- Alter patch proposals submitted by external experts; the diff you review also comes from the server.

The project files an external expert or guest can read are capped by what your computer recorded when it issued the invitation; editing the site's records cannot widen them.

For any site other than its own (including a server forwarded over SSH to a local port), your computer adds two limits: rewinding and reverting only handle patches this computer applied, and a private-chat tool runs only on an “Allow” signed by a paired device.

## Cloudflare Pages + D1

Requires Node.js 24+, npm and a Cloudflare account. `backend/worker.mjs` is bundled as the Pages `_worker.js`, bound to the D1 database `DB` (only the bound computer, its device list and display name) and the relay `RELAY`. Rooms, messages and attachments live in the computer's local website, not on the hosted site.

Select “Ask the platform steward to deploy” in the device pairing area of Settings, or run `codiscuss steward ask cloudflare-deploy --confirm`. Before first use, choose an app on the “Platform steward” page. If source is missing, the steward asks before cloning the tag matching your installed version. It shows the resources and commands and waits for approval before each Cloudflare write. It backs up D1 before an update. After switching apps, find “Past conversations” under “Steward configuration” on the right of the Platform steward page. See the [steward guide](guide/steward.md).

> [!IMPORTANT]
> Older hosted sites kept rooms of their own. Before upgrading, export them on the old hosted page with "Export all rooms" in the directory "…" menu and import them into the local website; after the upgrade the hosted site no longer serves them (the old D1 tables are kept, not dropped).

### Local Preview

```sh
npm ci
npm run db:local
npm run dev
```

Open <http://127.0.0.1:8787>.

### Create Your Configuration

Create the cloud resources from the repository root (replace the placeholders):

```sh
npm ci
npx wrangler login
npx wrangler d1 create YOUR_DATABASE_NAME
npx wrangler pages project create YOUR_PROJECT_NAME --production-branch main
```

Answer no if Wrangler offers to edit the root configuration. Copy the template to the private file `.wrangler/deploy/wrangler.jsonc` (ignored by Git):

```sh
mkdir -p .wrangler/deploy
cp wrangler.jsonc .wrangler/deploy/wrangler.jsonc
```

Then fill in your resources:

```json
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "YOUR_PROJECT_NAME",
  "pages_build_output_dir": "../../dist/pages",
  "compatibility_date": "2026-10-14",
  "d1_databases": [
    { "binding": "DB", "database_name": "YOUR_DATABASE_NAME", "database_id": "YOUR_DATABASE_ID" }
  ]
}
```

Keep the binding name `DB`, then add the `RELAY` binding as described under "Relay and entry" below.

### Initialize and Deploy

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
npm run deploy -- --cwd .wrangler/deploy
codiscuss local connect https://YOUR_PROJECT_NAME.pages.dev
```

On the machine that deployed the site (after `wrangler login`), `codiscuss local connect` creates a one-time binding token, binds this computer to the site and opens the local device settings, where phones and other devices pair. If agents run on another computer, run `codiscuss token` on the deploying machine and add `--setup-key TOKEN` there. Each token works once. The schema command above initializes an empty database; use the upgrade process below for existing sites.

### Upgrading an Existing Database

When the schema changes, upgrade remote D1 in this order: **export a backup → remove retired discussion tables → apply schema**, then deploy. Stop writes, preserve attachments and verify on a database copy first. Dropping tables requires the user's explicit confirmation. Applying only schema can leave foreign keys that prevent room deletion.

```sh
npx wrangler d1 export DB --remote --config .wrangler/deploy/wrangler.jsonc --output backup-before-upgrade.sql
```

After verifying the backup and obtaining approval to drop the retired tables:

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/migrations/drop_legacy_discussion.sql
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
```

The script removes retired scheduling and runtime records while retaining messages and current collaboration sessions. Old rooms without an owner credential remain readable but cannot be managed by the owner; existing member credentials retain their permissions. Stop on any failure. Atomicity of the complete migration on D1 has not been verified; keep the backup. Both scripts are safe to repeat after success.

Local Python sites detect the retired tables on startup, migrate in one transaction, then apply schema. Migration failure rolls back and aborts startup. Back up SQLite and attachments before upgrading; no manual migration is needed.

The hosted site no longer has an administrator account. Upgrade the site and codiscuss together, run `codiscuss local connect https://your-site` once to bind again with a new token, then pair each device again in front of the computer. The `--remote-port` entry of the local site is retired. A self-hosted Python site still signs in with an administrator account and its requests are not device-signed, so the computer trusts that site's administrator as you.

After publishing, check the page, `/api/health`, and:

```sh
codiscuss health --site https://YOUR_PROJECT_NAME.pages.dev
```

### Upgrading the Execution Capability Protocol

Upgrade the site and every connected runner together; the old delivery-name protocol is incompatible.

1. Pause new requests, end all active local executions, then stop runners and site writes. A website stop alone does not prove the original software has exited.
2. Follow “Upgrading an Existing Database” for backup, approved table removal and schema updates, creating `execution_capabilities`, `member_capabilities` and `late_answers`; add any missing columns in existing tables separately for the version being upgraded.
3. Update the site and runners, verify room reads, capability reports, stops and held deliveries, then resume requests.

The unused `execution_deliveries` table is retained without migration. It was never deployed online and contains only temporary test data. Retaining it does not provide mixed-version compatibility. Local Python sites also require executions to end before updating the site and runner together.

### Relay and entry

`deploy/updates.wrangler.jsonc` is a separate Worker with the Durable Object `MachineRelay` (within Cloudflare's free tier): the hosted page reads and writes the paired computer's rooms and runs local operations through it. The hosted site requires the relay; without it no rooms are shown. The relay only handles ciphertext.

First add the binding to your private configuration:

```json
"durable_objects": {
  "bindings": [
    { "name": "RELAY", "class_name": "MachineRelay", "script_name": "ai-co-discuss-updates" }
  ]
}
```

Then one command does the whole deployment:

```sh
node scripts/deploy_online.mjs --config .wrangler/deploy/wrangler.jsonc
```

It runs in a fixed order (each wrangler call is retried up to 5 times): deploy the relay Worker; generate the entry config and deploy the entry Worker; write the entry address back to `vars.ENTRY_URL` in the private configuration (unchanged if already equal); finally deploy Pages. The order matters: Pages fails if the bound script is missing, and the entry Worker uses the relay's Durable Object, so it must come after the relay. If the configuration has no `RELAY` binding, only Pages is deployed. The entry Worker address is printed at the end.

The entry Worker lets hosted accounts' users sign in from outside without your own domain. It gets its own `workers.dev` address (such as `https://codiscuss-entry.<account-subdomain>.workers.dev`), on a different origin from the online site, so hosted accounts' pages can't reach your paired devices' keys. Once `ENTRY_URL` is set, the online site hands it to hosted computers that connect. If you don't use hosting, the entry Worker is still deployed and harms nothing.

Service links (the order pages of **Listed**, `/o/<computer-id>/<token>`) are served by the online site itself, not the entry Worker: the page is a static page from the web build, and its requests go to your computer through the relay; the online site keeps no orders or access codes. It therefore needs the `RELAY` binding in the configuration. A link means only its computer ID and token, not the site's domain.

To troubleshoot, run the steps one by one:

```sh
npx wrangler deploy --config deploy/updates.wrangler.jsonc
node scripts/entry_config.mjs
npx wrangler deploy --dry-run --config .wrangler/entry.json
npx wrangler deploy --config .wrangler/entry.json
```

The generator copies the Pages DB binding, including its required database_id, from `.wrangler/deploy/wrangler.jsonc` into the private `.wrangler/entry.json`; the dry run should list the same DB and the RELAY binding, and uploads nothing. Then put the entry address in your private configuration as `"vars": { "ENTRY_URL": "https://codiscuss-entry.<account-subdomain>.workers.dev" }` and deploy Pages last.

The old version also provided a push object `DiscussionUpdates` (binding `UPDATES`), which is removed. If your private configuration still has an `UPDATES` binding, delete it and redeploy Pages first, then deploy the relay Worker; otherwise Pages loses the binding when the Worker drops the object.

To connect a hosted computer: in the admin panel of your computer (the one that deployed the online site), go to **Remote access → Current entry → ⋯**, choose **Generate access code**, fill in the deployment config path and online site address, and generate it (wrangler must be signed in; each code is single-use). Send it to the hosted computer, paste it after clicking **Turn on** on the **Cloudflare entry** card under **Remote access** there, then turn on **Use current entry** under **Overview → Sign-in entry → Hosted access**; it fetches the entry address and starts what it needs (an enabled Cloudflare Tunnel is unaffected and both can be on; `codiscuss admin entry join <code>` does all of this in one step). Hosted accounts can invite external experts by default: through your own domain when it is on, otherwise the panel binds each account to the current self-hosted entry for you; no access code is needed. The link the panel shows carries the computer's ID (`?m=…`); send it to the users. Their requests reach this computer's sign-in entry through the entry Worker and the relay, while sign-in, sessions and entry protection all stay on the computer. Cloudflare can see this traffic (as with a tunnel on your own domain), and every page request counts against the free Workers quota.

## Troubleshooting

- **`no such table`** — the connected database has no schema yet; check which database your configuration points to.
- **Port already in use** — the service refuses to share a port; choose another one.

## Official share site and website hosting (operators)

Online share links (`share.codiscuss.com`) and “Deploy as website” (`*.bimcanvas.com`) are provided by the operator's official services; neither visitors nor publishers deploy anything. The code and deployment notes for these services are not in this repository.
