// Module resolution for running pi-shared extension sources under plain `node`.
//
// Pi loads extensions with its own loader. Under plain Node (>= 22.18, which
// strips TypeScript types natively) two gaps remain, and both are closed here
// with in-thread `module.registerHooks` resolve hooks:
//   1. Extension sources import sibling `.ts` files through `.js` specifiers.
//   2. Extensions import the Pi SDK (`@earendil-works/*`) and `typebox`, which
//      are provided by the Pi runtime rather than installed in this checkout.
// Bare SDK specifiers first resolve normally; only when that fails are they
// resolved from the installed Pi runtime. Nothing is stubbed.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO_URL = pathToFileURL(REPO_ROOT).href;
const SDK_PACKAGE = path.join("@earendil-works", "pi-coding-agent");
const SDK_SPECIFIER_RE = /^(?:typebox|@earendil-works\/[^/]+)(?:\/.*)?$/;
const HOOKS_KEY = Symbol.for("pi-shared-mcp.resolve-hooks");

let cachedSdkRoot;

function isSdkDir(dir) {
	return Boolean(dir) && fs.existsSync(path.join(dir, "package.json"));
}

function globalNpmSdk() {
	try {
		const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
		return root ? path.join(root, SDK_PACKAGE) : undefined;
	} catch {
		return undefined;
	}
}

/** Directory of the installed `@earendil-works/pi-coding-agent` package, or undefined. */
export function sdkRoot(env = process.env) {
	if (cachedSdkRoot !== undefined) return cachedSdkRoot || undefined;
	const explicit = env.PI_SHARED_MCP_SDK_DIR?.trim();
	if (explicit) {
		cachedSdkRoot = isSdkDir(explicit) ? explicit : "";
		return cachedSdkRoot || undefined;
	}
	const candidates = [
		"/opt/homebrew/opt/pi-shared/libexec/runtime/node_modules",
		"/usr/local/opt/pi-shared/libexec/runtime/node_modules",
		"/opt/homebrew/lib/node_modules",
		"/usr/local/lib/node_modules",
	].map((dir) => path.join(dir, SDK_PACKAGE));
	cachedSdkRoot = candidates.find(isSdkDir)
		?? [globalNpmSdk(), path.join(REPO_ROOT, "tools", "typecheck", "node_modules", SDK_PACKAGE)].find(isSdkDir)
		?? "";
	return cachedSdkRoot || undefined;
}

export const SDK_MISSING_MESSAGE =
	"The Pi runtime SDK (@earendil-works/pi-coding-agent) was not found. Install Pi, or set PI_SHARED_MCP_SDK_DIR to the installed @earendil-works/pi-coding-agent package directory.";

function mapJsToTs(specifier, parentURL) {
	if (!specifier.startsWith(".") || !specifier.endsWith(".js") || !parentURL?.startsWith(REPO_URL)) return undefined;
	const js = new URL(specifier, parentURL);
	if (fs.existsSync(fileURLToPath(js))) return undefined;
	const ts = new URL(`${specifier.slice(0, -3)}.ts`, parentURL);
	return fs.existsSync(fileURLToPath(ts)) ? ts.href : undefined;
}

function resolve(specifier, context, nextResolve) {
	const mapped = mapJsToTs(specifier, context.parentURL);
	if (mapped) return nextResolve(mapped, context);
	try {
		return nextResolve(specifier, context);
	} catch (error) {
		if (!SDK_SPECIFIER_RE.test(specifier) || error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
		const root = sdkRoot();
		if (!root) throw new Error(SDK_MISSING_MESSAGE, { cause: error });
		return nextResolve(specifier, { ...context, parentURL: pathToFileURL(path.join(root, "package.json")).href });
	}
}

// Loading extension `.ts` sources from a package without "type": "module" makes
// Node print one MODULE_TYPELESS_PACKAGE_JSON warning per file (and, on older
// Node, a type-stripping ExperimentalWarning). They are expected here and would
// only add noise to the MCP client's server log.
function silenceExpectedWarnings() {
	const original = process.emitWarning;
	process.emitWarning = function emitWarning(warning, ...rest) {
		const options = rest[0];
		const code = typeof options === "object" && options ? options.code : rest[1];
		const type = typeof options === "object" && options ? options.type : options;
		const text = String(warning?.message ?? warning);
		if (code === "MODULE_TYPELESS_PACKAGE_JSON" || (type === "ExperimentalWarning" && /type stripping/i.test(text))) return;
		return original.call(this, warning, ...rest);
	};
}

/** Idempotently install the resolve hooks for this process. */
export function installResolveHooks() {
	if (globalThis[HOOKS_KEY]) return;
	silenceExpectedWarnings();
	if (typeof module.registerHooks !== "function") {
		throw new Error(`pi-shared MCP needs Node.js >= 22.18 (module.registerHooks and TypeScript type stripping); running ${process.version}.`);
	}
	module.registerHooks({ resolve });
	globalThis[HOOKS_KEY] = true;
}

/** Import a module relative to the pi-shared repository root, e.g. `extensions/panel/index.ts`. */
export function importRepoModule(relativePath) {
	installResolveHooks();
	return import(pathToFileURL(path.join(REPO_ROOT, relativePath)).href);
}

/** Import the Pi SDK, or throw an actionable error when it is not installed. */
export async function importSdk() {
	installResolveHooks();
	return import("@earendil-works/pi-coding-agent");
}

/** Whether Pi's project trust store explicitly trusts `cwd` (nearest entry). Fails closed. */
export async function isProjectTrusted(cwd) {
	try {
		const sdk = await importSdk();
		return new sdk.ProjectTrustStore(sdk.getAgentDir()).get(cwd) === true;
	} catch {
		return false;
	}
}
