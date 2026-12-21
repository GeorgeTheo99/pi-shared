import { constants, realpathSync, statSync, accessSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, dirname } from "node:path";
import { startManagedProcess } from "../_shared/managed-process.ts";

export type SetupAction = "plan" | "status" | "apply" | "check";
export interface SetupReport {
	schemaVersion: 2;
	component: "peekaboo";
	action: SetupAction;
	ok: boolean;
	summary: string;
	actions: string[];
	warnings: string[];
	errors: string[];
	nextSteps: string[];
	planId?: string;
	evidence: {
		mode: "direct" | "bridge";
		bridgeSocketPath: string | null;
		bridgeSocketState: "not-applicable" | "missing" | "present" | "invalid";
		permissionSource: "local" | "bridge" | null;
		binaryPath: string | null;
		binaryPresent: boolean;
		configuration: "missing" | "matching" | "conflict" | "invalid";
		runnable: "not-tested" | "yes" | "no";
		permissions: Record<"screenRecording" | "accessibility" | "eventSynthesizing", "unknown" | "granted" | "denied">;
		mcp: "not-tested" | "connected" | "failed";
		toolCount: number | null;
		desktop: "not-tested";
	};
}

const MAX_OUTPUT = 64 * 1024;
export function parseReport(text: string, action: SetupAction): SetupReport {
	if (Buffer.byteLength(text) > MAX_OUTPUT) throw new Error("Setup result exceeded its size limit.");
	let value: any;
	try { value = JSON.parse(text); } catch { throw new Error("The setup backend did not return versioned JSON. Update the owning pi-shared installation; no automatic update was attempted."); }
	const strings = (v: unknown) => Array.isArray(v) && v.length <= 50 && v.every(s => typeof s === "string" && s.length <= 4096);
	const e = value?.evidence;
	if (value?.schemaVersion !== 2 || value.component !== "peekaboo" || value.action !== action ||
		typeof value.ok !== "boolean" || typeof value.summary !== "string" || value.summary.length > 4096 ||
		!["actions", "warnings", "errors", "nextSteps"].every(k => strings(value[k])) ||
		(value.planId !== undefined && !/^[a-f0-9]{64}$/.test(value.planId)) ||
		!e || !["direct", "bridge"].includes(e.mode) ||
		!(e.mode === "direct"
			? e.bridgeSocketPath === null && e.bridgeSocketState === "not-applicable"
			: (e.bridgeSocketPath === null
				? !value.ok && e.bridgeSocketState === "invalid"
				: typeof e.bridgeSocketPath === "string" && e.bridgeSocketPath.length <= 4096 && isAbsolute(e.bridgeSocketPath) &&
					!/[\x00-\x1f\x7f]/.test(e.bridgeSocketPath) && ["missing", "present", "invalid"].includes(e.bridgeSocketState))) ||
		!(e.permissionSource === null || e.permissionSource === (e.mode === "bridge" ? "bridge" : "local")) ||
		!(e.binaryPath === null || typeof e.binaryPath === "string" && isAbsolute(e.binaryPath)) ||
		typeof e.binaryPresent !== "boolean" || !["missing", "matching", "conflict", "invalid"].includes(e.configuration) ||
		!["not-tested", "yes", "no"].includes(e.runnable) || !["not-tested", "connected", "failed"].includes(e.mcp) ||
		!(e.toolCount === null || Number.isSafeInteger(e.toolCount) && e.toolCount >= 0 && e.toolCount <= 10000) ||
		e.desktop !== "not-tested" || !["screenRecording", "accessibility", "eventSynthesizing"].every(k =>
			["unknown", "granted", "denied"].includes(e.permissions?.[k]))) {
		throw new Error("Unsupported or malformed Peekaboo setup response. Update the owning pi-shared installation; desktop readiness is unknown.");
	}
	return value;
}

// Homebrew commonly makes its prefix/Cellar group-writable on macOS: group
// admin (80) by default, or staff (20) on user-owned/migrated prefixes. Accept
// only those two directories for this exact package layout and a caller in that
// group, never an arbitrary group-writable source checkout, package subdirectory
// or executable. Homebrew already trusts these groups with its shared tree.
export function homebrewAdminAncestor(executable: string, ancestor: string, gid: number, mode: number,
	platform: string = process.platform, groups: number[] = process.getgroups?.() ?? [],
	owner: number = process.getuid?.() ?? -1, uid: number = process.getuid?.() ?? -2): boolean {
	const cellar = executable.match(/^(\/opt\/homebrew|\/usr\/local)\/Cellar\/pi-shared\/[^/]+\/bin\/pi-shared$/)?.[1];
	return platform === "darwin" && cellar !== undefined &&
		(ancestor === cellar || ancestor === `${cellar}/Cellar`) && groups.includes(gid) &&
		// Every local user is in staff, so a staff prefix must also be the caller's own.
		(gid === 80 || gid === 20 && owner === uid) &&
		!(mode & 0o002);
}

// Deliberately do not search the project or PATH for an installer to execute.
export function resolveSetupExecutable(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_SHARED_SETUP_BIN;
	const candidates = override !== undefined ? [override] : ["/opt/homebrew/bin/pi-shared", "/usr/local/bin/pi-shared"];
	for (const candidate of candidates) {
		if (!isAbsolute(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) throw new Error("PI_SHARED_SETUP_BIN must be an absolute executable path.");
		try {
			const resolved = realpathSync(candidate);
			const file = statSync(resolved);
			const uid = process.getuid?.();
			if (!file.isFile() || (file.uid !== 0 && file.uid !== uid) || (file.mode & 0o022)) throw new Error("Unsafe setup executable ownership or permissions.");
			for (let parent = dirname(resolved); parent !== dirname(parent); parent = dirname(parent)) {
				const info = statSync(parent);
				// A sticky temporary root is permitted for explicitly selected development fixtures.
				if (info.uid !== 0 && info.uid !== uid) throw new Error(`Unsafe setup executable ancestor: "${parent}" is owned by another user.`);
				if ((info.mode & 0o022) && !(info.mode & 0o1000) && !homebrewAdminAncestor(resolved, parent, info.gid, info.mode, process.platform, process.getgroups?.() ?? [], info.uid))
					throw new Error(`Unsafe setup executable ancestor: "${parent}" is writable by other users. Fix with: chmod go-w "${parent}"`);
			}
			accessSync(resolved, constants.X_OK);
			return resolved;
		} catch (error: any) {
			if (!override && error?.code === "ENOENT") continue;
			throw error;
		}
	}
	throw new Error("The owning pi-shared setup CLI was not found. Install it first, or explicitly set PI_SHARED_SETUP_BIN to a trusted source installation. Project/PATH discovery is not used.");
}

export async function runSetupProcess(command: string, args: string[], signal: AbortSignal, applying = false): Promise<{ stdout: string; exitCode: number }> {
	if (signal.aborted) throw new Error("Setup canceled before execution.");
	let stdout = "";
	let bytes = 0;
	const env: NodeJS.ProcessEnv = { ...process.env, PYTHONNOUSERSITE: "1", PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" };
	delete env.PYTHONPATH;
	delete env.PYTHONHOME;
	const handle = startManagedProcess({
		command, args, cwd: homedir(), env, signal,
		runTimeoutMs: applying ? 600_000 : 90_000, termGraceMs: 1000,
		maxStderrBytes: 4096, maxEventBytes: MAX_OUTPUT, limitStdoutEvents: false, cleanupOnExit: true,
		onStdoutChunk(chunk) {
			bytes += Buffer.byteLength(chunk);
			if (bytes > MAX_OUTPUT) handle.terminate("output_limit", "Setup result exceeded its size limit.");
			else stdout += chunk;
		},
	});
	const result = await handle.completion;
	if (signal.aborted || result.terminationReason || result.cleanup !== "confirmed") {
		throw new Error(`Setup ${result.terminationReason ?? "cleanup-unconfirmed"}. Changes may be partial; inspect /setup before retrying. No automatic retry was attempted.`);
	}
	if (result.exitCode === null) throw new Error("Setup ended without an exit status; result is unverified.");
	return { stdout, exitCode: result.exitCode };
}

export interface SetupFeature {
	id: string;
	label: string;
	status: string;
	isNew: boolean;
}

// Only display metadata. Never accept a command or arguments from the catalog.
export function parseFeatures(text: string): SetupFeature[] {
	if (Buffer.byteLength(text) > MAX_OUTPUT) throw new Error("Setup result exceeded its size limit.");
	const invalid = new Error("Unsupported or malformed feature catalog.");
	let value: any;
	try { value = JSON.parse(text); } catch { throw invalid; }
	if (value?.schemaVersion !== 1 || !Array.isArray(value.features) || value.features.length > 50) throw invalid;
	const plain = (s: unknown, max: number) => typeof s === "string" && s.length <= max &&
		!!s.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
	const features: SetupFeature[] = [];
	for (const row of value.features) {
		if (!plain(row?.id, 64) || !/^[a-z][a-z0-9-]*$/.test(row.id)) throw invalid;
		const { id, label, description, status, isNew } = row;
		if (!plain(label, 80) || !plain(description, 1024) || !plain(status, 48) || typeof isNew !== "boolean" ||
			features.some(item => item.id === id || item.label === label)) throw invalid;
		features.push({ id, label, status, isNew });
	}
	return features;
}

export async function runFeaturesBackend(command: string, agentDir: string, signal: AbortSignal): Promise<SetupFeature[]> {
	if (!isAbsolute(agentDir) || /[\x00-\x1f\x7f]/.test(agentDir)) throw new Error("Setup requires an absolute profile path.");
	const result = await runSetupProcess(command, ["features", "--json", "--agent-dir", agentDir],
		AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
	if (result.exitCode !== 0) throw new Error("Feature catalog unavailable.");
	return parseFeatures(result.stdout);
}

export async function runBackend(command: string, action: SetupAction, extra: string[], signal: AbortSignal): Promise<SetupReport> {
	const result = await runSetupProcess(command, ["peekaboo", action, "--json", ...extra], signal, action === "apply");
	const report = parseReport(result.stdout, action);
	if ((result.exitCode === 0) !== report.ok) throw new Error("Setup exit status contradicted its report; result is unverified.");
	return report;
}

export type FreeflowSetupAction = "plan" | "status" | "apply" | "check" | "adopt" | "release";
export interface FreeflowSetupReport {
	schemaVersion: 1;
	component: "freeflow";
	action: FreeflowSetupAction;
	ok: boolean;
	summary: string;
	actions: string[];
	warnings: string[];
	errors: string[];
	nextSteps: string[];
	planId?: string;
	evidence: {
		appPath: string;
		installed: boolean;
		version: string | null;
		build: number | null;
		bundleId: string | null;
		cliPath: string;
		cliPresent: boolean;
		ownership: "missing" | "managed" | "independent" | "legacy" | "unknown";
		controller: "freeflow" | "peekaboo" | "none" | "conflict";
		mcpConfigured: boolean;
		running: "not-tested" | "yes" | "no";
		access: string;
		permissions: Record<"accessibility" | "screenRecording" | "inputMonitoring", "unknown" | "granted" | "denied">;
		desktop: "not-tested";
	};
}

export function parseFreeflowReport(text: string, action: FreeflowSetupAction): FreeflowSetupReport {
	if (Buffer.byteLength(text) > MAX_OUTPUT) throw new Error("Setup result exceeded its size limit.");
	let value: any;
	try { value = JSON.parse(text); } catch { throw new Error("Freeflow setup backend did not return versioned JSON. Update the owning pi-shared CLI; no automatic update was attempted."); }
	const strings = (v: unknown) => Array.isArray(v) && v.length <= 50 && v.every(s => typeof s === "string" && s.length <= 4096);
	const e = value?.evidence;
	if (value?.schemaVersion !== 1 || value.component !== "freeflow" || value.action !== action ||
		typeof value.ok !== "boolean" || typeof value.summary !== "string" || value.summary.length > 4096 ||
		!["actions", "warnings", "errors", "nextSteps"].every(k => strings(value[k])) ||
		(value.planId !== undefined && !/^[a-f0-9]{64}$/.test(value.planId)) ||
		!e || typeof e.appPath !== "string" || typeof e.installed !== "boolean" ||
		typeof e.cliPath !== "string" || typeof e.cliPresent !== "boolean" ||
		!["missing", "managed", "independent", "legacy", "unknown"].includes(e.ownership) ||
		!["freeflow", "peekaboo", "none", "conflict"].includes(e.controller) ||
		typeof e.mcpConfigured !== "boolean" || !["not-tested", "yes", "no"].includes(e.running) ||
		typeof e.access !== "string" || e.desktop !== "not-tested" ||
		!["accessibility", "screenRecording", "inputMonitoring"].every(k => ["unknown", "granted", "denied"].includes(e.permissions?.[k]))) {
		throw new Error("Unsupported or malformed Freeflow setup response. Update the owning pi-shared CLI; desktop readiness is unknown.");
	}
	return value;
}

export async function runFreeflowBackend(command: string, action: FreeflowSetupAction, extra: string[], signal: AbortSignal): Promise<FreeflowSetupReport> {
	const applying = action === "apply" || action === "adopt" || action === "release";
	const result = await runSetupProcess(command, ["freeflow", action, "--json", ...extra], signal, applying);
	const report = parseFreeflowReport(result.stdout, action);
	if ((result.exitCode === 0) !== report.ok) throw new Error("Freeflow setup exit status contradicted its report; result is unverified.");
	return report;
}
