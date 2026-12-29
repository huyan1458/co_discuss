import assert from "node:assert/strict";
import test from "node:test";
import { icon_url } from "../frontend/icon-url.js";
import { portrait_src } from "../frontend/expert-portraits.js";

const path = "/icons/openai.svg";
const hash = "012345abcdef";

function versions(t, table) {
  const previous = globalThis.__CODISCUSS_ICON_VERSIONS__;
  globalThis.__CODISCUSS_ICON_VERSIONS__ = table;
  t.after(() => {
    if (previous === undefined) delete globalThis.__CODISCUSS_ICON_VERSIONS__;
    else globalThis.__CODISCUSS_ICON_VERSIONS__ = previous;
  });
}

test("accepts 12 to 64 hexadecimal digits and reads the current version", t => {
  versions(t, { [path]: hash });
  assert.equal(icon_url(path), path + "?v=" + hash);
  globalThis.__CODISCUSS_ICON_VERSIONS__[path] = "A".repeat(64);
  assert.equal(icon_url(path), path + "?v=" + "A".repeat(64));
});

test("missing table or entry keeps the original URL", t => {
  versions(t, undefined);
  assert.equal(icon_url(path), path);
  globalThis.__CODISCUSS_ICON_VERSIONS__ = {};
  assert.equal(icon_url(path), path);
});

test("rejects invalid hashes", t => {
  versions(t, {});
  for (const value of ["a".repeat(11), "a".repeat(65), hash + "g", 123456789012, null]) {
    globalThis.__CODISCUSS_ICON_VERSIONS__[path] = value;
    assert.equal(icon_url(path), path);
  }
});

test("leaves queries, inline images and unrelated paths untouched even with a matching key", t => {
  const urls = [path + "?", path + "?size=2", path + "?v=" + hash, "data:image/png;base64,AA==", "/other.svg", "https://example.org" + path];
  versions(t, Object.fromEntries(urls.map(url => [url, hash])));
  for (const url of urls) assert.equal(icon_url(url), url);
});

test("versions all 16 built-in portraits and preserves uploaded and empty portraits", t => {
  versions(t, {});
  for (let i = 1; i <= 16; i++) {
    const name = "card-" + String(i).padStart(2, "0");
    const url = "/icons/" + name + ".webp";
    globalThis.__CODISCUSS_ICON_VERSIONS__[url] = hash;
    assert.equal(portrait_src(name), url + "?v=" + hash);
  }
  assert.equal(portrait_src("data:image/webp;base64,AA=="), "data:image/webp;base64,AA==");
  assert.equal(portrait_src(undefined), "");
});
