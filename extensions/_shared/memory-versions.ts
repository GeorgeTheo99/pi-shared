import { createHash } from "node:crypto";
import { atomicWriteJson } from "./file-lock.ts";
import { readPlainMemory } from "./memory-file.ts";

// A bounded sidecar, never part of the prompt. Callers hold the normal memory
// lock for writes. Bind snapshots to a project, not to the current worktree.
const MAX_VERSIONS = 10;
type Version = { saved: string; text: string; digest: string };

function digest(id: string, text: string) {
	return createHash("sha256").update(id).update("\0").update(text).digest("hex");
}

export function readVersions(path: string, id: string): Version[] {
	let raw;
	try {
		raw = readPlainMemory(`${path}.versions.json`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (raw.stat.mode & 0o077) throw new Error("Memory versions must be private");
	try {
		const versions = JSON.parse(raw.text);
		if (Array.isArray(versions) && versions.length <= MAX_VERSIONS && versions.every(v =>
			typeof v.text === "string" && v.digest === digest(id, v.text) && new Date(v.saved).toISOString() === v.saved
		)) return versions;
	} catch { /* Never expose a JSON parse error containing memory text. */ }
	throw new Error("Invalid project memory versions");
}

export async function saveVersion(path: string, id: string, text: string) {
	const previous = readVersions(path, id);
	const version = { saved: new Date().toISOString(), text, digest: digest(id, text) };
	const versions = [version, ...previous.filter(v => v.digest !== version.digest)].slice(0, MAX_VERSIONS);
	// Keep even hand-edited documents within readPlainMemory's 1 MiB ceiling.
	while (Buffer.byteLength(JSON.stringify(versions)) >= 1024 * 1024) {
		if (versions.length === 1) throw new Error("Memory too large for a recovery snapshot");
		versions.pop();
	}
	await atomicWriteJson(`${path}.versions.json`, versions);
}
