import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillPath = join(root, "skills", "consumer-first-webdesign", "SKILL.md");

test("consumer-first-webdesign frontmatter is loadable and scoped to consumer landing pages", () => {
  const content = readFileSync(skillPath, "utf8");
  const match = content.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "SKILL.md must have YAML frontmatter");
  const frontmatter = match[1];
  assert.equal(frontmatter.match(/^name:\s*(.+)$/m)?.[1], "consumer-first-webdesign");
  const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? "";
  assert.ok(description.length > 0 && description.length <= 1024, `description length ${description.length}`);
  assert.match(description, /consumer/i);
  assert.match(description, /not for in-product/i);
});
