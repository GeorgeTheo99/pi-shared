import { BorderedLoader, getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	resolveSetupExecutable, runBackend, runFeaturesBackend, runFreeflowBackend,
	type FreeflowSetupAction, type FreeflowSetupReport, type SetupAction, type SetupReport,
} from "./backend.ts";
import { CAPABILITIES, clean, isCapability, runCapabilityBackend, runCapabilityWizard } from "./capabilities.ts";

type Run = (action: SetupAction, extra: string[]) => Promise<SetupReport>;
type FreeflowRun = (action: FreeflowSetupAction, extra: string[]) => Promise<FreeflowSetupReport>;

const DESKTOP = [
	{ id: "freeflow", name: "Freeflow", label: "Mac computer use (recommended)" },
	{ id: "peekaboo", name: "Peekaboo", label: "Mac computer use" },
];
const LEGACY_ENTRIES = [...DESKTOP.map(({ id, name, label }) => ({ id, label: `${name} — ${label}` })), ...CAPABILITIES];
const TERMINAL_FEATURES = [
	{ id: "pi-jobs", label: "Scheduled jobs" },
	{ id: "model-gateway", label: "Model Gateway" },
	{ id: "omlx", label: "Local oMLX models" },
];
const TARGETS = [...DESKTOP, ...CAPABILITIES, ...TERMINAL_FEATURES];

const RECOMMENDED = "Set up Peekaboo (recommended)";
const ADVANCED = "Advanced…";
/** Where Peekaboo.app opens its Bridge socket; the backend still verifies it. */
const APP_SOCKET = join(homedir(), "Library/Application Support/Peekaboo/bridge.sock");
type WizardContext = Pick<ExtensionCommandContext, "ui">;

export function formatReport(report: SetupReport): string {
	const e = report.evidence;
	const perms = e.permissionSource === null && Object.values(e.permissions).every(v => v === "unknown") ? [] :
		[`Permissions (${e.permissionSource ?? "unverified source"}): screen ${e.permissions.screenRecording}, accessibility ${e.permissions.accessibility}, input ${e.permissions.eventSynthesizing}`];
	// Compact: only facts that were established or will change. Desktop use is never tested here.
	return [
		clean(report.summary),
		`Host: ${e.mode === "bridge" ? `Peekaboo.app Bridge (socket ${e.bridgeSocketState}${e.bridgeSocketPath && e.bridgeSocketPath !== APP_SOCKET ? `: ${clean(e.bridgeSocketPath)}` : ""})` : "direct CLI"}`,
		`CLI: ${clean(e.binaryPath ?? "not selected")}${e.binaryPresent ? "" : " (not installed)"}${e.runnable === "not-tested" ? "" : `; runs: ${e.runnable}`}`,
		`MCP: ${e.configuration}${e.mcp === "not-tested" ? "" : `; ${e.mcp}`}${e.toolCount === null ? "" : `; ${e.toolCount} tools`}`,
		...perms,
		...report.actions.map(s => `• ${clean(s)}`),
		...report.warnings.map(s => `Warning: ${clean(s)}`),
		...report.errors.map(s => `Error: ${clean(s)}`),
		...report.nextSteps.map(s => `Next: ${clean(s)}`),
	].join("\n");
}

// A conflict may be an outdated setup-managed install, which the backend upgrades; it refuses custom commands.
const isFresh = (plan: SetupReport) => ["missing", "conflict"].includes(plan.evidence.configuration);

function replaceOptions(options: string[], remove: string[], add: string[]): string[] {
	return [...options.filter((value, index) => !remove.includes(value) &&
		!(index > 0 && remove.includes(options[index - 1]) && options[index - 1] !== "--install")), ...add];
}

export async function runWizard(ctx: WizardContext, run: Run, signal: AbortSignal = new AbortController().signal): Promise<void> {
	let options: string[] = [];
	let plan = await run("plan", options);
	// The first menu offers one opinionated route; every individual choice
	// stays one step away under Advanced.
	let advanced = false;
	while (!signal.aborted) {
		// Inventory only matters when it blocks progress or the user is choosing routes.
		if (!plan.ok || advanced || plan.warnings.length || plan.nextSteps.length || !plan.evidence.binaryPresent && !isFresh(plan))
			ctx.ui.notify(formatReport(plan), plan.ok ? "info" : "warning");
		const choices: string[] = [];
		const fresh = isFresh(plan);
		if (!advanced) {
			if (fresh) choices.push(RECOMMENDED);
			if (plan.evidence.binaryPresent) choices.push("Check CLI and permissions (no desktop actions)");
			choices.push(ADVANCED, "Done / cancel");
			const choice = await ctx.ui.select("Peekaboo setup", choices, { signal });
			if (signal.aborted || !choice || !choices.includes(choice) || choice === "Done / cancel") return;
			if (choice === ADVANCED) {
				advanced = true;
				continue;
			}
			if (choice.startsWith("Check CLI")) {
				const checked = await run("check", options);
				ctx.ui.notify(formatReport(checked), checked.ok ? "info" : "warning");
				return;
			}
			// Recommended: the desktop app owns permissions (Bridge). The backend
			// installs and launches the app when needed, and the CLI only when none was found.
			options = ["--mode", "bridge", "--bridge-socket", plan.evidence.bridgeSocketPath ?? APP_SOCKET, "--install-app", ...(plan.evidence.binaryPresent ? [] : ["--install"])];
			plan = await run("plan", options);
		} else {
			if (plan.evidence.binaryPresent) choices.push("Check CLI and permissions (no desktop actions)");
			if (plan.ok && plan.planId && plan.evidence.binaryPresent && plan.evidence.configuration === "missing") choices.push("Configure Peekaboo MCP");
			choices.push("Use desktop app Bridge (app owns permissions)", "Use direct CLI (full tool catalog)", "Choose an existing Peekaboo executable");
			if (!plan.evidence.binaryPresent && !["conflict", "invalid"].includes(plan.evidence.configuration)) choices.push("Preview CLI install (4.9.5)");
			if (plan.evidence.mode === "bridge" && plan.evidence.binaryPresent) choices.push("Install and launch Peekaboo.app");
			choices.push("Done / cancel");
			const choice = await ctx.ui.select("Peekaboo setup — choose the permission host", choices, { signal });
			if (signal.aborted || !choice || !choices.includes(choice) || choice === "Done / cancel") return;
			if (choice.startsWith("Use desktop app Bridge")) {
				const socket = await ctx.ui.input("Absolute socket path for your running Peekaboo desktop app",
					plan.evidence.bridgeSocketPath ?? APP_SOCKET, { signal });
				if (signal.aborted || socket === undefined || !socket.trim()) return;
				if (!isAbsolute(socket.trim()) || /[\x00-\x1f\x7f]/.test(socket)) {
					ctx.ui.notify("Use an absolute socket path, not a shell command or ~/ shortcut.", "error");
					return;
				}
				options = replaceOptions(options, ["--mode", "--bridge-socket"], ["--mode", "bridge", "--bridge-socket", socket.trim()]);
				plan = await run("plan", options);
				continue;
			}
			if (choice.startsWith("Use direct CLI")) {
				options = replaceOptions(options, ["--mode", "--bridge-socket"], ["--mode", "direct"]);
				plan = await run("plan", options);
				continue;
			}
			if (choice === "Choose an existing Peekaboo executable") {
				const path = await ctx.ui.input("Absolute path to a trusted Peekaboo executable", plan.evidence.binaryPath ?? "/absolute/path/to/peekaboo", { signal });
				if (signal.aborted || path === undefined || !path.trim()) return;
				if (!isAbsolute(path.trim()) || /[\x00-\x1f\x7f]/.test(path)) {
					ctx.ui.notify("Use an absolute executable path, not a shell command or ~/ shortcut.", "error");
					return;
				}
				options = replaceOptions(options, ["--binary", "--install"], ["--binary", path.trim()]);
				plan = await run("plan", options);
				continue;
			}
			if (choice.startsWith("Check CLI")) {
				const checked = await run("check", options);
				ctx.ui.notify(formatReport(checked), checked.ok ? "info" : "warning");
				return;
			}
			if (choice.startsWith("Preview CLI install")) {
				options = replaceOptions(options, ["--binary", "--install"], ["--install"]);
				plan = await run("plan", options);
			}
			if (choice === "Install and launch Peekaboo.app") {
				options = [...options, "--install-app"];
				plan = await run("plan", options);
			}
		}
		if (!plan.ok || !plan.planId) {
			ctx.ui.notify(formatReport(plan), "warning");
			return;
		}
		const approved = await ctx.ui.confirm("Apply this Peekaboo setup plan?", [
			formatReport(plan),
			plan.evidence.mode === "bridge"
				? `Uses Peekaboo.app's permissions with the full tool catalog.${options.includes("--install-app") ? " Installs the signed app into /Applications if missing, then launches it." : ""} Needs the app running and the desktop unlocked; OS permissions are granted by you.`
				: "Exposes the full tool catalog with direct CLI ownership, including foreground control. OS permissions are granted by you.",
		].join("\n\n"), { signal });
		if (signal.aborted || !approved) return;
		const applied = await run("apply", [...options, "--yes", "--expected-plan", plan.planId]);
		// One concise success message; drop only the backend's generic steps that it restates.
		const generic = /^(In System Settings|Run pi-shared peekaboo check|Restart Pi or \/reload)/;
		ctx.ui.notify(applied.ok ? [clean(applied.summary),
			...applied.warnings.map(s => `Warning: ${clean(s)}`),
			...applied.nextSteps.filter(s => !generic.test(s)).map(s => `Next: ${clean(s)}`),
			applied.evidence.mode === "bridge"
				? "Next: in System Settings › Privacy & Security, allow Peekaboo under Accessibility and Screen & System Audio Recording (its MCP server cannot start without Screen Recording) and keep Peekaboo.app running."
				: "Next: grant the Pi host Accessibility and Screen & System Audio Recording when macOS asks.",
			"Then restart Pi or run /reload, and /setup peekaboo to check."].join("\n")
			: formatReport(applied), applied.ok ? "info" : "warning");
		return;
	}
}

export function formatFreeflowReport(report: FreeflowSetupReport): string {
	const e = report.evidence;
	const perms = Object.values(e.permissions).every(v => v === "unknown") ? [] : [
		`Permissions: screen ${e.permissions.screenRecording}, accessibility ${e.permissions.accessibility}, input ${e.permissions.inputMonitoring}`,
	];
	return [
		clean(report.summary),
		`App: ${clean(e.appPath)}${e.installed ? ` (${clean(e.version ?? "unknown")}, ${e.ownership})` : " (not installed)"}`,
		`Controller: ${e.controller}; MCP configured: ${e.mcpConfigured ? "yes" : "no"}${e.running === "not-tested" ? "" : `; resident: ${e.running} (${clean(e.access)})`}`,
		...perms,
		...report.actions.map(s => `• ${clean(s)}`),
		...report.warnings.map(s => `Warning: ${clean(s)}`),
		...report.errors.map(s => `Error: ${clean(s)}`),
		...report.nextSteps.map(s => `Next: ${clean(s)}`),
	].join("\n");
}

function freeflowApproval(plan: FreeflowSetupReport, adopt = false): string {
	const switching = ["peekaboo", "conflict"].includes(plan.evidence.controller);
	// Shorten known boilerplate only. Keep the install target, profile and any new actions or warnings.
	const actions = plan.actions
		.filter(s => !switching || s !== "Disable `peekaboo` in mcp.json so only one desktop controller runs (Peekaboo.app is kept).")
		.map(s => clean(s)
			.replace("Record pi-shared updater ownership in ~/Library/Application Support/Freeflow/management.json.", "pi-shared manages app updates.")
			.replace("Configure `freeflow` MCP server (/Applications/Freeflow.app/Contents/MacOS/freeflow mcp) in ", "Configure Freeflow MCP in "));
	const warnings = plan.warnings.filter(s => !adopt ||
		s !== "Freeflow.app is independently installed; run `pi-shared freeflow adopt` if you want pi-shared to manage its updates.");
	return [
		...actions,
		...(adopt ? ["pi-shared takes over updates from Freeflow’s standalone updater."] : []),
		switching ? "Switch desktop control to Freeflow. Peekaboo MCP will be disabled, not uninstalled."
			: "Use Freeflow as Pi’s desktop controller.",
		"You grant Accessibility, Screen Recording and Input Monitoring in macOS.",
		...warnings.map(s => `Warning: ${clean(s)}`),
	].join("\n");
}

function showFreeflowResult(ctx: WizardContext, report: FreeflowSetupReport): void {
	if (!report.ok || report.action === "check") {
		ctx.ui.notify(formatFreeflowReport(report), report.ok ? "info" : "warning");
		return;
	}
	ctx.ui.notify([clean(report.summary), ...report.warnings.map(s => `Warning: ${clean(s)}`), ...report.nextSteps.map(clean)].join("\n"), "info");
}

export async function runFreeflowWizard(ctx: WizardContext, run: FreeflowRun, signal: AbortSignal = new AbortController().signal): Promise<void> {
	const plan = await run("plan", []);
	if (signal.aborted) return;
	if (!plan.ok) {
		ctx.ui.notify(formatFreeflowReport(plan), "warning");
		return;
	}
	const choices: string[] = [];
	if (!plan.evidence.installed || plan.evidence.ownership === "legacy" || !plan.evidence.mcpConfigured || plan.evidence.controller === "conflict") {
		choices.push("Install / configure Freeflow (recommended)");
	}
	if (plan.evidence.installed && plan.evidence.ownership === "independent") {
		choices.push("Adopt standalone Freeflow into pi-shared updates");
	}
	if (plan.evidence.installed && plan.evidence.cliPresent) {
		choices.push("Check Freeflow resident & permissions (read-only)");
	}
	if (plan.evidence.ownership === "managed") {
		choices.push("Release updater ownership back to standalone Freeflow");
	}
	choices.push("Done / cancel");
	const choice = await ctx.ui.select("Freeflow setup", choices, { signal });
	if (signal.aborted || !choice || !choices.includes(choice) || choice === "Done / cancel") return;
	if (choice.startsWith("Check Freeflow")) {
		showFreeflowResult(ctx, await run("check", []));
		return;
	}
	if (!plan.planId) {
		ctx.ui.notify("Freeflow setup needs a current plan. Update the pi-shared CLI and try again.", "warning");
		return;
	}
	if (choice.startsWith("Adopt standalone")) {
		const approved = await ctx.ui.confirm("Adopt Freeflow updates into pi-shared?", freeflowApproval(plan, true), { signal });
		if (signal.aborted || !approved) return;
		showFreeflowResult(ctx, await run("adopt", ["--yes", "--expected-plan", plan.planId]));
		return;
	}
	if (choice.startsWith("Release updater")) {
		const approved = await ctx.ui.confirm("Release Freeflow updater ownership?",
			"Freeflow’s standalone updater takes over. The app stays installed.", { signal });
		if (signal.aborted || !approved) return;
		showFreeflowResult(ctx, await run("release", ["--yes", "--expected-plan", plan.planId]));
		return;
	}
	const approved = await ctx.ui.confirm("Apply this Freeflow setup plan?", freeflowApproval(plan), { signal });
	if (signal.aborted || !approved) return;
	showFreeflowResult(ctx, await run("apply", ["--yes", "--expected-plan", plan.planId]));
}

export default function setupExtension(pi: ExtensionAPI) {
	let active: AbortController | undefined;
	let inFlight: Promise<unknown> | undefined;
	pi.on("session_shutdown", async () => {
		active?.abort();
		// Pi can exit immediately after this hook. Keep it alive until the
		// runner has completed its bounded TERM/KILL process-group cleanup.
		await inFlight?.catch(() => {});
	});
	pi.registerCommand("setup", {
		description: "Manage Pi features and check your setup",
		getArgumentCompletions: (prefix) => {
			const matches = TARGETS.filter(item => item.id.startsWith(prefix))
				.map(item => ({ value: item.id, label: `${item.id} — ${item.label}` }));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") { ctx.ui.notify("/setup requires interactive Pi. Use pi-shared setup --plan for a terminal preview, or pi-shared capability --help for capability previews.", "error"); return; }
			if (active || !ctx.isIdle()) { ctx.ui.notify("Wait for current work/setup to finish before opening setup.", "warning"); return; }
			let target = args.trim();
			if (target && !TARGETS.some(item => item.id === target)) { ctx.ui.notify(`Usage: /setup [${TARGETS.map(item => item.id).join("|")}]`, "warning"); return; }
			const controller = new AbortController();
			active = controller;
			try {
				async function progress<T>(action: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
					if (controller.signal.aborted) throw new Error("Setup canceled.");
					const outcome = await ctx.ui.custom<{ report?: T; error?: string }>((tui, theme, _keys, done) => {
						const loader = new BorderedLoader(tui, theme, target ? `${target} setup: ${action}…` : "Loading features…");
						// Esc cancels the entire wizard, but wait for process-group cleanup before closing.
						loader.signal.addEventListener("abort", () => controller.abort(), { once: true });
						const pending = operation(controller.signal);
						inFlight = pending;
						void pending.then(
							report => done({ report }), error => done({ error: error instanceof Error ? error.message : String(error) }),
						).finally(() => { if (inFlight === pending) inFlight = undefined; });
						return loader;
					});
					if (!outcome) controller.abort();
					if (outcome?.report === undefined || controller.signal.aborted) throw new Error(outcome?.error ?? "Setup canceled.");
					return outcome.report;
				}
				if (!target) {
					let entries: { id: string; label: string }[] = LEGACY_ENTRIES;
					try {
						const executable = resolveSetupExecutable();
						const features = await progress("features", signal => runFeaturesBackend(executable, resolve(getAgentDir()), signal));
						entries = [
							...features.map(({ id, label, status, isNew }) => ({ id, label: `${isNew ? "[New] " : ""}${label} · ${status}` })),
							...CAPABILITIES.filter(item => !features.some(row => row.id === item.id)),
						];
					} catch {
						// Discovery is optional on older installations. Never reopen the menu after Esc.
						if (controller.signal.aborted) return;
					}
					const selected = await ctx.ui.select("Set up Pi", [...entries.map(item => item.label), "Cancel"], { signal: controller.signal });
					target = entries.find(item => item.label === selected)?.id ?? "";
					if (!target || controller.signal.aborted) return;
				}
				// New CLI features are discoverable before there is a dedicated Pi wizard.
				// Keep the handoff fixed: no backend-supplied string becomes a command.
				if (!TARGETS.some(item => item.id === target)) {
					ctx.ui.notify("Open Manage features in a separate terminal:\npi-shared features", "info");
					return;
				}
				const terminal = TERMINAL_FEATURES.find(item => item.id === target);
				if (terminal) {
					ctx.ui.notify(`Run in a separate terminal:\npi-shared features ${terminal.id}`, "info");
					return;
				}
				const command = resolveSetupExecutable();
				if (target === "freeflow") {
					await runFreeflowWizard(ctx, (action, extra) => progress(action, signal => runFreeflowBackend(command, action, ["--agent-dir", getAgentDir(), ...extra], signal)), controller.signal);
				} else if (target === "peekaboo") {
					await runWizard(ctx, (action, extra) => progress(action, signal => runBackend(command, action, ["--agent-dir", getAgentDir(), ...extra], signal)), controller.signal);
				} else if (isCapability(target)) {
					const id = target;
					if (id === "mcp") ctx.ui.notify(`Current-session legacy adapter tool: ${pi.getAllTools().some(tool => tool.name === "mcp") ? "registered; restart after migration" : "not registered"}. Official MCP connection status is in /mcp; tool registration alone is not readiness.`, "info");
					await runCapabilityWizard(ctx, id, (action, options, extra) => progress(action, signal => runCapabilityBackend(command, id, action, options, {
						project: realpathSync(ctx.cwd), agentDir: realpathSync(getAgentDir()), sharedRoot: realpathSync(fileURLToPath(new URL("../../", import.meta.url))), nodeExecutable: realpathSync(process.execPath),
					}, signal, extra)), controller.signal);
				}
			} catch (error) {
				ctx.ui.notify(clean(error instanceof Error ? error.message : String(error)), "error");
			} finally {
				if (active === controller) active = undefined;
			}
		},
	});
}
