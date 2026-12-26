import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const libraries = JSON.parse(readFileSync(new URL("libraries.json", root), "utf8"));

test("hosted files are listed, unchanged and licensed", () => {
  const listed = libraries.flatMap((l: any) => l.files);
  for (const { path, sha256 } of listed) {
    assert.equal(createHash("sha256").update(readFileSync(new URL(`files/${path}`, root))).digest("hex"), sha256, path);
  }
  const present = globSync("*/*/*.*", { cwd: new URL("files/", root) }).filter((p) => /\.(js|css)$/.test(p));
  assert.deepEqual(present.sort(), listed.map((f: any) => f.path).sort());
  for (const l of libraries.filter((l: any) => l.source.startsWith("npm:"))) {
    assert.ok(existsSync(new URL(`files/${l.name}/${l.version}/LICENSE.md`, root)), l.name);
  }
});

test("the skill and template only use hosted files that exist", () => {
  const known = new Set(libraries.flatMap((l: any) => l.files.map((f: any) => f.path)));
  for (const file of ["SKILL.md", "template.html"]) {
    const text = readFileSync(new URL(`../../skill/aeppchen/${file}`, root), "utf8");
    const used = [...text.matchAll(/\/_aeppchen\/lib\/([^"'\s)]+)/g)].map((m) => m[1]);
    assert.ok(used.length >= 4, file);
    for (const path of used) assert.ok(known.has(path), `${file}: ${path}`);
  }
});
