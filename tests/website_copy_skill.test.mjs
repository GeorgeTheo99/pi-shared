import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = join(root, "skills", "website-copy");
const read = path => readFileSync(join(skillDir, path), "utf8");

function anchors(markdown) {
  const seen = new Set();
  for (const [, heading] of markdown.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = heading.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "").replace(/ /g, "-");
    let slug = base;
    for (let suffix = 1; seen.has(slug); suffix++) slug = `${base}-${suffix}`;
    seen.add(slug);
  }
  return seen;
}

test("website-copy frontmatter is loadable and scoped away from interface microcopy", () => {
  const [, frontmatter] = read("SKILL.md").match(/^---\n([\s\S]*?)\n---\n/);
  assert.equal(frontmatter.match(/^name:\s*(.+)$/m)[1], "website-copy");
  const description = frontmatter.match(/^description:\s*(.+)$/m)[1];
  assert.ok(description.length <= 1024, `description is ${description.length} characters`);
  assert.match(description, /headline/);
  assert.match(description, /Not for in-product interface microcopy/);
});

test("website-copy local links and heading anchors resolve", () => {
  const documents = ["SKILL.md", ...readdirSync(join(skillDir, "reference")).map(name => `reference/${name}`)];
  for (const document of documents) {
    for (const [, link] of read(document).matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
      const [path, fragment] = link.split("#");
      const target = path ? join(dirname(join(skillDir, document)), path) : join(skillDir, document);
      assert.ok(existsSync(target), `Broken link in ${document}: ${link}`);
      if (fragment) assert.ok(anchors(readFileSync(target, "utf8")).has(fragment), `Broken anchor in ${document}: ${link}`);
    }
  }
});

test("vendored marketingskills files match the checksums in NOTICE.md", () => {
  const notice = read("third_party/marketingskills/NOTICE.md");
  const entries = [...notice.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)];
  assert.equal(entries.length, 2);
  for (const [, expected, path] of entries) {
    assert.equal(createHash("sha256").update(readFileSync(join(skillDir, path))).digest("hex"), expected, path);
  }
});
