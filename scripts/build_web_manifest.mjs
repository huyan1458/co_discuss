/**
 * Build and sign (or verify) web/web-manifest.json for the decoupled web shell.
 *
 * The manifest lists every online web asset (both main package web/ and companion codiscuss-assets)
 * with its raw SHA-256, byte size and MIME type. When the maintainer's Ed25519 release signing key
 * is present (`CODISCUSS_WEB_SIGNING_KEY_FILE` or `~/.codiscuss-operator/web-release-ed25519.json`),
 * the manifest is signed so any remote web shell carrying the official release public key can verify
 * authenticity before executing scripts. Without a private key, an unsigned development manifest is
 * emitted (`unsigned: true`) so local `npm run build` never blocks contributors.
 */
import { createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Official Ed25519 public JWK embedded in the web shell and used by CI to verify releases. */
export const OFFICIAL_WEB_PUBLIC_JWK = {
  kty: "OKP",
  crv: "Ed25519",
  x: "o1rPD7J6Qj5xGn6Vn4aEJhQiupQbOPCDVIh9Mh7zL_4",
};

/**
 * Parse a custom Ed25519 release public key from input or build environment (`CODISCUSS_WEB_PUBLIC_KEY` or `CODISCUSS_WEB_PUBLIC_JWK`).
 * Accepts a JWK object, a JSON string (`{"kty":"OKP","crv":"Ed25519","x":"..."}` or `{"public_jwk":{...}}`),
 * or a bare 43-character base64url Ed25519 `x` coordinate. Falls back to `OFFICIAL_WEB_PUBLIC_JWK` when unset.
 */
export function resolve_public_jwk(explicit_public_key = undefined, env = process.env) {
  const raw = explicit_public_key !== undefined
    ? explicit_public_key
    : (env?.CODISCUSS_WEB_PUBLIC_KEY || env?.CODISCUSS_WEB_PUBLIC_JWK || "");
  if (!raw) return OFFICIAL_WEB_PUBLIC_JWK;

  let candidate = raw;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (!trimmed) return OFFICIAL_WEB_PUBLIC_JWK;
    if (trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed);
      candidate = parsed.public_jwk || parsed;
    } else {
      candidate = { kty: "OKP", crv: "Ed25519", x: trimmed };
    }
  } else if (typeof candidate === "object" && candidate.public_jwk) {
    candidate = candidate.public_jwk;
  }

  if (
    !candidate
    || typeof candidate !== "object"
    || candidate.kty !== "OKP"
    || candidate.crv !== "Ed25519"
    || typeof candidate.x !== "string"
    || !/^[A-Za-z0-9_-]{43}$/.test(candidate.x)
  ) {
    throw new Error("Invalid Ed25519 public key (expected OKP/Ed25519 JWK or 43-char base64url x coordinate)");
  }
  // Validate with Node crypto so invalid curve points fail at build time rather than in the browser.
  createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: candidate.x }, format: "jwk" });
  return { kty: "OKP", crv: "Ed25519", x: candidate.x };
}

export const MANIFEST_VERSION = 1;
export const MIN_SHELL_VERSION = 1;
export const RELAY_PROTOCOL_VERSION = 1;

const LOCAL_ONLY = new Set(["admin.html", "admin.js", "admin.css", "mark.svg", "mark-tile.svg", "web-manifest.json"]);
const EXCLUDED_FILES = /(?:^|\/)quickjs-eval\.(?:js|wasm)$/;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".icc": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export function content_type_for(file_path) {
  const ext = extname(file_path).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function is_included_web_file(web_root, file_path) {
  const rel = relative(web_root, file_path).split(sep);
  if (!rel.length || rel[0] === "modern" || LOCAL_ONLY.has(rel[0])) return false;
  if (rel.some((part) => part.startsWith("."))) return false;
  const posix_rel = rel.join("/");
  if (EXCLUDED_FILES.test(posix_rel)) return false;
  return true;
}

async function walk_files(root_dir, current = root_dir, out = []) {
  if (!existsSync(current)) return out;
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await walk_files(root_dir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** Locate companion preview assets (`pdfjs`, `office`, `katex`, `video-compress.js`) if installed alongside `source_root`. */
export function locate_companion_web(source_root) {
  const root = resolve(source_root);
  const direct = join(root, "web");
  if (existsSync(join(direct, "pdfjs", "pdf.min.mjs"))) return direct;
  let cursor = root;
  for (;;) {
    if (posix.basename(cursor.replaceAll("\\", "/")) !== "node_modules") {
      const candidate = join(cursor, "node_modules", "codiscuss-assets", "web");
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

/** Canonical signing payload string for a manifest object (excludes `signature` and `unsigned`). */
export function canonical_manifest_payload(manifest) {
  const sorted_files = {};
  for (const key of Object.keys(manifest.files || {}).sort()) {
    const entry = manifest.files[key];
    sorted_files[key] = {
      sha256: String(entry.sha256),
      size: Number(entry.size),
      type: String(entry.type),
    };
  }
  return JSON.stringify({
    manifest_version: Number(manifest.manifest_version),
    app_version: String(manifest.app_version),
    min_shell_version: Number(manifest.min_shell_version),
    relay_protocol: Number(manifest.relay_protocol ?? RELAY_PROTOCOL_VERSION),
    files: sorted_files,
  });
}

/** Compute the stable SHA-256 hex identifier of a manifest's canonical payload. */
export function manifest_payload_hash(manifest) {
  return createHash("sha256").update(canonical_manifest_payload(manifest)).digest("hex");
}

/** Sign a manifest using an Ed25519 private JWK. */
export function sign_manifest(manifest, private_jwk) {
  const payload = Buffer.from(canonical_manifest_payload(manifest), "utf8");
  const key = createPrivateKey({ key: private_jwk, format: "jwk" });
  const sig = signBytes(null, payload, key);
  const result = { ...manifest, signature: sig.toString("base64url") };
  delete result.unsigned;
  return result;
}

/** Verify a manifest's Ed25519 signature against `public_jwk` (defaults to `OFFICIAL_WEB_PUBLIC_JWK`). */
export function verify_manifest(manifest, public_jwk = OFFICIAL_WEB_PUBLIC_JWK) {
  if (!manifest || typeof manifest !== "object" || typeof manifest.signature !== "string" || !manifest.signature) {
    return false;
  }
  if (manifest.manifest_version !== MANIFEST_VERSION || !manifest.files || typeof manifest.files !== "object") {
    return false;
  }
  try {
    const payload = Buffer.from(canonical_manifest_payload(manifest), "utf8");
    const key = createPublicKey({ key: public_jwk, format: "jwk" });
    const sig = Buffer.from(manifest.signature, "base64url");
    return verifyBytes(null, payload, key, sig);
  } catch {
    return false;
  }
}

function resolve_signing_key(explicit_key_file) {
  if (explicit_key_file === false) return null;
  const env_file = explicit_key_file || process.env.CODISCUSS_WEB_SIGNING_KEY_FILE || "";
  if (env_file) {
    const raw = JSON.parse(readFileSync(resolve(env_file), "utf8"));
    return raw.private_jwk || raw;
  }
  if (process.env.CODISCUSS_WEB_SIGNING_UNSIGNED === "1") return null;
  const default_file = join(homedir(), ".codiscuss-operator", "web-release-ed25519.json");
  if (existsSync(default_file)) {
    const raw = JSON.parse(readFileSync(default_file, "utf8"));
    return raw.private_jwk || raw;
  }
  return null;
}

/**
 * Scan `source_root/web` (plus companion assets if separate) and write `web/web-manifest.json`.
 *
 * @param {object} [options]
 * @param {string} [options.source_root]
 * @param {string} [options.output_file]
 * @param {object|null|false} [options.private_jwk] Explicit private JWK, or `false` to force unsigned.
 * @param {string|false} [options.key_file]
 */
export async function build_web_manifest(options = {}) {
  const source_root = resolve(options.source_root || PROJECT_ROOT);
  const web_root = join(source_root, "web");
  const pkg_path = join(source_root, "package.json");
  const app_version = options.app_version
    || (existsSync(pkg_path) ? JSON.parse(await readFile(pkg_path, "utf8")).version : "0.0.0");

  const files_map = new Map();
  const collect_from = async (root_dir) => {
    for (const full of await walk_files(root_dir)) {
      if (!is_included_web_file(root_dir, full)) continue;
      const rel = "/" + relative(root_dir, full).split(sep).join("/");
      if (files_map.has(rel)) continue;
      const bytes = await readFile(full);
      const record = {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        type: content_type_for(full),
      };
      files_map.set(rel, record);
      if (rel === "/index.html") {
        files_map.set("/index.app.html", { ...record });
      }
    }
  };

  await collect_from(web_root);
  const companion = locate_companion_web(source_root);
  if (companion && resolve(companion) !== resolve(web_root)) {
    await collect_from(companion);
  }

  const files = {};
  for (const key of [...files_map.keys()].sort()) {
    files[key] = files_map.get(key);
  }

  let manifest = {
    manifest_version: MANIFEST_VERSION,
    app_version,
    min_shell_version: MIN_SHELL_VERSION,
    relay_protocol: RELAY_PROTOCOL_VERSION,
    files,
  };

  const private_jwk = options.private_jwk !== undefined
    ? options.private_jwk
    : resolve_signing_key(options.key_file);

  if (private_jwk) {
    manifest = sign_manifest(manifest, private_jwk);
  } else {
    manifest = { ...manifest, unsigned: true, signature: "" };
  }

  const output_file = options.output_file === null
    ? null
    : resolve(options.output_file || join(web_root, "web-manifest.json"));
  if (output_file) {
    await writeFile(output_file, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }
  return manifest;
}

async function cli() {
  const args = process.argv.slice(2);
  if (args.includes("--verify")) {
    const positional = args.filter((arg) => !arg.startsWith("--"));
    const target = resolve(positional[0] || join(PROJECT_ROOT, "web", "web-manifest.json"));
    const manifest = JSON.parse(await readFile(target, "utf8"));
    const public_jwk = resolve_public_jwk();
    if (!verify_manifest(manifest, public_jwk)) {
      process.stderr.write(`Manifest signature verification failed: ${target}\n`);
      process.exit(1);
    }
    const pkg_version = JSON.parse(await readFile(join(PROJECT_ROOT, "package.json"), "utf8")).version;
    if (args.includes("--match-package") && manifest.app_version !== pkg_version) {
      process.stderr.write(`Manifest version ${manifest.app_version} does not match package.json ${pkg_version}\n`);
      process.exit(1);
    }
    process.stdout.write(`Verified web-manifest.json (v${manifest.app_version}, ${Object.keys(manifest.files).length} files)\n`);
    return;
  }
  const source_root = args[0] ? resolve(args[0]) : PROJECT_ROOT;
  const manifest = await build_web_manifest({ source_root });
  process.stdout.write(
    `Built web-manifest.json: v${manifest.app_version}, ${Object.keys(manifest.files).length} files (${manifest.unsigned ? "unsigned-dev" : "signed"})\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await cli();
}
