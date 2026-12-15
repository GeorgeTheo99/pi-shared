import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { atomicWriteText, withInterprocessLock } from "./file-lock.ts";
import { checkMemoryMutation, readPlainMemory } from "./memory-file.ts";
import { looksSecretish, MAX_MEMORY_CHARS, MEMORY_STAMP, parseMemoryDocument, scanHeadings } from "./project-memory.ts";

const protectedNotes = /\b(?:owners?|users?|decisions?|polic(?:y|ies)|pinned|protected|preferences?|do not (?:delete|remove|archive))\b/i;

function revision(path: string, text: string) {
	return createHash("sha256").update(path).update("\0").update(text).digest("hex");
}

function ageDays(time: number) {
	return Math.max(0, Math.floor((Date.now() - time) / 86_400_000));
}

// Use line/section numbers for owner review. Never return paths, headings,
// excerpts, or the keys used for duplicate comparison, even for hand edits.
function inspect(path: string, text: string, stat: ReturnType<typeof readPlainMemory>["stat"]) {
	const document = text.replace(/\r\n/g, "\n");
	const parsed = parseMemoryDocument(document);
	const lines = document.split("\n");
	const starts = scanHeadings(lines).titles.flatMap((title, i) => title === undefined ? [] : [i]);
	const seen = new Map<string, number>();
	const duplicates: { kind: string; line: number; firstLine: number }[] = [];
	function compare(kind: string, value: string, line: number) {
		const key = `${kind}:${value.trim().toLowerCase().replace(/\s+/g, " ")}`;
		const firstLine = seen.get(key);
		if (firstLine === undefined) seen.set(key, line);
		else duplicates.push({ kind, line, firstLine });
	}
	const sections = parsed.sections.map(({ title, body }, i) => {
		const line = starts[i] + 1;
		const [first, ...rest] = body.split("\n");
		const date = MEMORY_STAMP.exec(first)?.[1];
		const time = date ? Date.parse(date) : NaN;
		const updated = date && Number.isFinite(time) && new Date(time).toISOString().startsWith(date) ? date : null;
		const content = date ? rest.join("\n") : body;
		compare("heading", title, line);
		if (content.trim()) compare("body", content, line);
		return {
			id: i + 1, line, chars: lines.slice(starts[i], starts[i + 1]).join("\n").length,
			updated, ageDays: updated ? ageDays(time) : null, protected: protectedNotes.test(`${title}\n${body}`),
		};
	});
	lines.forEach((line, i) => {
		const bullet = /^\s*[-*+]\s+(.+)$/.exec(line)?.[1];
		if (bullet) compare("bullet", bullet, i + 1);
	});
	return {
		revision: revision(path, text), bytes: stat.size, chars: document.length, limit: MAX_MEMORY_CHARS,
		modifiedAt: stat.mtime.toISOString(), ageDays: ageDays(stat.mtimeMs),
		unclosedFence: parsed.unclosedFence, possibleSecret: looksSecretish(document), sections, duplicates,
	};
}

export function reviewMemory(path: string) {
	const { text, stat } = readPlainMemory(path);
	return inspect(path, text, stat);
}

// Owner-only, one section per reviewed revision. Keep the entire original,
// not a rolling .bak, and leave other lines (including CRLF) byte-for-byte.
export async function archiveSection(path: string, id: number, expected: string) {
	if (!/^(?:memory|[a-z0-9._-]+-[a-f0-9]{24})\.md$/.test(basename(path))) throw new Error("Not a memory filename");
	checkMemoryMutation(path);
	return withInterprocessLock(`${path}.lock`, async () => {
		const { text, stat } = readPlainMemory(path);
		const review = inspect(path, text, stat);
		const section = review.sections[id - 1];
		if (review.revision !== expected || !section || section.protected || review.unclosedFence || review.possibleSecret) {
			throw new Error("Stale or protected memory");
		}
		const lines = text.split("\n");
		const start = section.line - 1;
		const next = review.sections[id];
		const after = [...lines.slice(0, start), ...(next ? lines.slice(next.line - 1) : [""])].join("\n");
		const backupSuffix = `.archive-${expected}.bak`;
		writeFileSync(path + backupSuffix, text, { flag: "wx", mode: 0o600 });
		if (readPlainMemory(path).text !== text) throw new Error("Stale memory");
		await atomicWriteText(path, after);
		return { archived: id, backupSuffix };
	});
}
