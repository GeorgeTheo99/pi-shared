import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Unlike interactive project memory, a job or maintenance operation must never
// follow a link. Allow macOS's standard /tmp and /var aliases, not custom ones.
export function isPlainMemoryDirectory(directory: string): boolean {
	const absolute = resolve(directory);
	const expected = process.platform === "darwin" ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : absolute;
	return realpathSync.native(absolute) === expected;
}

export function checkMemoryDirectory(directory: string): void {
	if (!isPlainMemoryDirectory(directory)) throw new Error("Linked memory directories are not allowed");
}

export function checkMemoryMutation(path: string): void {
	checkMemoryDirectory(dirname(path));
	const lock = lstatSync(`${path}.lock`, { throwIfNoEntry: false });
	if (lock && !lock.isDirectory()) throw new Error("Unsafe memory lock");
	// Stale-lock recovery may read a legacy owner marker before unlinking it.
	for (const file of [`${path}.bak`, `${path}.lock/owner.json`]) {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe memory lock or backup");
	}
}

export function readPlainMemory(path: string) {
	checkMemoryDirectory(dirname(path));
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > 1024 * 1024) throw new Error("Unsafe or oversized memory file");
		const raw = readFileSync(fd);
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
		return { text, stat };
	} finally {
		closeSync(fd);
	}
}
