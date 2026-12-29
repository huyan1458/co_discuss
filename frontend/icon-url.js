/** Both the shell and the Python entry page inject hashes keyed by asset path. */
export function icon_url(path) {
  if (typeof path !== "string" || !path.startsWith("/icons/") || path.includes("?")) return path;
  const hash = globalThis.__CODISCUSS_ICON_VERSIONS__?.[path];
  return typeof hash === "string" && /^[0-9a-f]{12,64}$/i.test(hash) ? `${path}?v=${hash}` : path;
}
