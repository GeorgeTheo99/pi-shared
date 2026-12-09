import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrivateCorpus, type PrivateCorpus } from "./corpus.ts";
import { resolveKnowledgeRoot } from "./paths.ts";
import { structuredTool } from "../_shared/structured-result.ts";

const searchSchema = Type.Object({
	query: Type.String(), mode: Type.String(), count: Type.Integer(), private_index: Type.String(),
	warning: Type.Optional(Type.String()), source_id: Type.Optional(Type.String()),
	results: Type.Array(Type.Object({
		score: Type.Number(), kind: Type.String({ enum: ["metadata", "source_card", "document_page"] }),
		source_id: Type.String(), source_title: Type.String(), title: Type.String(), snippet: Type.String(),
		page: Type.Optional(Type.Integer()), method: Type.Optional(Type.String()), note: Type.Optional(Type.String()),
		path: Type.Optional(Type.String()), url: Type.Optional(Type.String()), access: Type.Optional(Type.String()),
		license_status: Type.Optional(Type.String()), ingest_policy: Type.Optional(Type.String()),
	}, { additionalProperties: false })),
}, { additionalProperties: false });

interface SourceRecord {
	id: string;
	title: string;
	authors?: string[];
	canonical_url?: string;
	access?: string;
	license_status?: string;
	ingest_policy?: string;
	tags?: string[];
	searxng_queries?: string[];
}

interface SourceManifest {
	version: number;
	name: string;
	selection_method?: string;
	runtime_policy?: string;
	sources: SourceRecord[];
}

interface Chunk {
	id: string;
	sourceId: string;
	sourceTitle: string;
	title: string;
	text: string;
	path?: string;
	url?: string;
	access?: string;
	tags: string[];
	licenseStatus?: string;
	ingestPolicy?: string;
	kind: "metadata" | "source_card" | "document_page";
	page?: number;
	method?: string;
	note?: string;
}

const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"how",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"to",
	"use",
	"what",
	"when",
	"with",
]);

function currentFileDir() {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return typeof __dirname !== "undefined" ? __dirname : process.cwd();
	}
}

const extensionDir = currentFileDir();
const packageRoot = resolve(extensionDir, "../..");
function readManifest(kbRoot: string): SourceManifest {
	return JSON.parse(readFileSync(join(kbRoot, "sources.json"), "utf8")) as SourceManifest;
}

function walkMarkdown(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		// Recovery README/PDFs are not editorial cards or extracted passages.
		if (name === "pdf-downloads") continue;
		const fullPath = join(dir, name);
		const stat = statSync(fullPath);
		if (stat.isDirectory()) out.push(...walkMarkdown(fullPath));
		else if (stat.isFile() && name.endsWith(".md")) out.push(fullPath);
	}
	return out.sort();
}

function parseFrontmatter(text: string): { attrs: Record<string, string>; body: string } {
	if (!text.startsWith("---\n")) return { attrs: {}, body: text };
	const end = text.indexOf("\n---\n", 4);
	if (end === -1) return { attrs: {}, body: text };
	const raw = text.slice(4, end).trim();
	const attrs: Record<string, string> = {};
	for (const line of raw.split(/\r?\n/)) {
		const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (match) attrs[match[1]] = match[2].replace(/^['\"]|['\"]$/g, "");
	}
	return { attrs, body: text.slice(end + 5) };
}

function slugify(value: string) {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

function tokenize(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^a-z0-9+#.]+/g)
		.map((token) => token.trim())
		.filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function sectionChunks(markdown: string): Array<{ title: string; text: string }> {
	const chunks: Array<{ title: string; text: string }> = [];
	let currentTitle = basename("document");
	let currentLines: string[] = [];

	function flush() {
		const text = currentLines.join("\n").trim();
		if (text.length > 80) chunks.push({ title: currentTitle, text });
		currentLines = [];
	}

	for (const line of markdown.split(/\r?\n/)) {
		const heading = line.match(/^(#{1,4})\s+(.+)$/);
		if (heading) {
			flush();
			currentTitle = heading[2].trim();
		} else {
			currentLines.push(line);
		}
	}
	flush();
	return chunks;
}

function sourceToChunk(source: SourceRecord): Chunk {
	const text = [
		`${source.title}`,
		`Authors: ${(source.authors ?? []).join(", ")}`,
		`Access: ${source.access ?? "unknown"}`,
		`License: ${source.license_status ?? "unknown"}`,
		`Ingest policy: ${source.ingest_policy ?? "unknown"}`,
		`Tags: ${(source.tags ?? []).join(", ")}`,
		`SearXNG queries: ${(source.searxng_queries ?? []).join("; ")}`,
		`URL: ${source.canonical_url ?? ""}`,
	].join("\n");

	return {
		id: `source:${source.id}`,
		kind: "metadata",
		sourceId: source.id,
		sourceTitle: source.title,
		title: `${source.title} source metadata`,
		text,
		url: source.canonical_url,
		access: source.access,
		tags: source.tags ?? [],
		licenseStatus: source.license_status,
		ingestPolicy: source.ingest_policy,
	};
}

function buildChunks(kbRoot: string, privateCorpus: PrivateCorpus): Chunk[] {
	const corpusRoot = join(kbRoot, "corpus");
	const manifest = readManifest(kbRoot);
	const sourcesById = new Map(manifest.sources.map((source) => [source.id, source]));
	const chunks: Chunk[] = manifest.sources.map(sourceToChunk);

	for (const file of walkMarkdown(corpusRoot)) {
		const raw = readFileSync(file, "utf8");
		const { attrs, body } = parseFrontmatter(raw);
		const sourceId = attrs.source_id || slugify(basename(file, ".md"));
		const source = sourcesById.get(sourceId);
		let index = 0;
		for (const section of sectionChunks(body)) {
			chunks.push({
				id: `${sourceId}:${slugify(section.title) || index}:${index}`,
				kind: "source_card",
				sourceId,
				sourceTitle: source?.title ?? sourceId,
				title: section.title,
				text: section.text,
				path: file,
				url: source?.canonical_url,
				access: source?.access,
				tags: source?.tags ?? [],
				licenseStatus: source?.license_status,
				ingestPolicy: source?.ingest_policy,
			});
			index++;
		}
	}
	for (const doc of privateCorpus.documents) {
		if (doc.status !== "indexed") continue;
		const source = sourcesById.get(doc.source_id)!;
		for (const page of doc.pages) {
			chunks.push({
				id: `${doc.file}:page:${page.page}`, kind: "document_page",
				sourceId: doc.source_id, sourceTitle: source.title, title: `PDF page ${page.page}`,
				text: page.text.replace(/\s+/g, " ").trim(),
				path: join(corpusRoot, "pdf-downloads", doc.file),
				page: page.page, method: doc.method, note: doc.note,
				access: "private_local_text", tags: source.tags ?? [], licenseStatus: source.license_status,
				ingestPolicy: "Private local copy; completeness, edition, and redistribution rights unverified.",
			});
		}
	}
	return chunks;
}

function scoreChunk(chunk: Chunk, query: string, mode: "auto" | "keyword" | "exact") {
	// Book title/tag matches alone must not make every page look like evidence.
	const haystack = (chunk.kind === "document_page" ? chunk.text : `${chunk.sourceTitle}\n${chunk.title}\n${chunk.tags.join(" ")}\n${chunk.text}`).toLowerCase();
	const phrase = query.toLowerCase().replace(/\s+/g, " ").trim();
	if (!phrase) return 0;

	const exactHit = haystack.includes(phrase);
	if (mode === "exact") return exactHit ? 100 : 0;

	const terms = [...new Set(tokenize(query))];
	if (terms.length === 0) return exactHit ? 100 : 0;

	let score = exactHit ? 30 : 0;
	let covered = 0;
	const titleHaystack = `${chunk.sourceTitle} ${chunk.title}`.toLowerCase();
	const tagHaystack = chunk.tags.join(" ").toLowerCase();
	for (const term of terms) {
		const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
		const matches = haystack.match(re)?.length ?? 0;
		if (matches > 0) covered++;
		score += Math.min(matches, 8);
		if (chunk.kind !== "document_page") {
			if (titleHaystack.includes(term)) score += 6;
			if (tagHaystack.includes(term)) score += 4;
		}
	}
	score += (covered / terms.length) * 20;
	return score;
}

function makeSnippet(text: string, query: string, maxLength: number) {
	const terms = tokenize(query);
	const lower = text.toLowerCase();
	let pos = lower.indexOf(query.toLowerCase().replace(/\s+/g, " ").trim());
	if (pos === -1) {
		for (const term of terms) {
			pos = lower.indexOf(term.toLowerCase());
			if (pos !== -1) break;
		}
	}
	if (pos === -1) pos = 0;
	const start = Math.max(0, pos - Math.floor(maxLength / 3));
	const end = Math.min(text.length, start + maxLength);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < text.length ? "…" : "";
	return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

function formatSearchResults(results: Array<{ chunk: Chunk; score: number }>, query: string) {
	if (results.length === 0) {
		return `No local software KB results for ${JSON.stringify(query)}. Try broader terms or use kb_sources to inspect the selected KB root and local coverage.`;
	}
	return results
		.map(({ chunk, score }, index) => {
			const fields = [
				`${index + 1}. ${chunk.sourceTitle} — ${chunk.title}`,
				`   score: ${score.toFixed(1)} | source_id: ${chunk.sourceId} | kind: ${chunk.kind} | access: ${chunk.access ?? "unknown"}`,
				chunk.page ? `   PDF page: ${chunk.page} | extraction: ${chunk.method} | completeness: unverified` : undefined,
				chunk.note ? `   note: ${chunk.note}` : undefined,
				chunk.path ? `   path: ${chunk.path}` : undefined,
				chunk.url ? `   url: ${chunk.url}` : undefined,
				chunk.licenseStatus ? `   license: ${chunk.licenseStatus}` : undefined,
				`   snippet: ${makeSnippet(chunk.text, query, 700)}`,
			];
			return fields.filter(Boolean).join("\n");
		})
		.join("\n\n");
}

function documentStatus(corpus: PrivateCorpus) {
	return corpus.documents.map(({ pages, ...doc }) => ({ ...doc, indexed_pages: pages.length }));
}

function privateStatus(corpus: PrivateCorpus) {
	const indexed = corpus.documents.filter((doc) => doc.status === "indexed");
	const issues = corpus.documents.filter((doc) => doc.status !== "indexed").map((doc) => `${doc.file}: ${doc.status}`);
	return `Private index: ${corpus.state}; ${indexed.length} documents, ${indexed.reduce((sum, doc) => sum + doc.pages.length, 0)} nonempty PDF pages searchable. Completeness/edition/rights unverified.${corpus.warning ? ` ${corpus.warning}` : ""}${issues.length ? ` Issues: ${issues.join("; ")}` : ""}`;
}

export default function softwareKnowledgeBase(pi: ExtensionAPI) {
	const kbRoot = resolveKnowledgeRoot(packageRoot);
	const corpusRoot = join(kbRoot, "corpus");
	pi.registerTool(structuredTool(defineTool({
		name: "kb_search",
		label: "Software KB Search",
		exposure: "deferred",
		description: "Search software-engineering source cards/catalog and available private extracted book pages. Returns source IDs, PDF page citations, content kind, and local-index status; availability is not completeness.",
		promptSnippet: "Search curated software-engineering classic texts, source cards, and metadata.",
		promptGuidelines: [
			"Use kb_search when answering questions about classic software engineering texts, design principles, reliability, architecture, refactoring, testing, delivery, or software project practice.",
			"For kb_search, metadata/source_card results are pointers or editorial summaries, not book quotations. document_page results are private extracted passages; cite source_id and physical PDF page. OCR may contain errors; completeness/edition/redistribution rights are unverified. Use kb_read for surrounding page text.",
		],
		parameters: Type.Object({
			query: Type.String({ minLength: 1, maxLength: 2000, description: "Search query, concept, phrase, or question." }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum results to return. Default 5, max 20." })),
			content_only: Type.Optional(Type.Boolean({ description: "Return only extracted document passages, excluding metadata/editorial cards." })),
			mode: Type.Optional(
				Type.Union([Type.Literal("auto"), Type.Literal("keyword"), Type.Literal("exact")], {
					description: "Search mode. exact requires an exact phrase match; keyword/auto use lexical scoring.",
				}),
			),
			source_id: Type.Optional(Type.String({ description: "Optional source id filter, e.g. sicp or sre-book." })),
		}),
		async execute(_toolCallId, params) {
			const limit = Math.max(1, Math.min(Number(params.limit ?? 5), 20));
			const mode = (params.mode ?? "auto") as "auto" | "keyword" | "exact";
			const sourceId = params.source_id?.trim();
			if (!params.query.trim()) throw new Error("Search query must not be blank");
			const privateCorpus = loadPrivateCorpus(kbRoot);
			const chunks = buildChunks(kbRoot, privateCorpus).filter((chunk) => (!sourceId || chunk.sourceId === sourceId) && (!params.content_only || chunk.kind === "document_page"));
			const results = chunks
				.map((chunk) => ({ chunk, score: scoreChunk(chunk, params.query, mode) }))
				.filter((result) => result.score > 0)
				.sort((a, b) => b.score - a.score)
				.slice(0, limit);

			return {
				content: [{ type: "text", text: `${privateStatus(privateCorpus)}\n\n${formatSearchResults(results, params.query)}` }],
				details: {
					query: params.query,
					kb_root: kbRoot,
					private_index: privateCorpus.state,
					warning: privateCorpus.warning,
					local_documents: documentStatus(privateCorpus),
					mode,
					source_id: sourceId,
					count: results.length,
					results: results.map(({ chunk, score }) => ({
						score,
						kind: chunk.kind, page: chunk.page, method: chunk.method, note: chunk.note,
						source_id: chunk.sourceId,
						source_title: chunk.sourceTitle,
						title: chunk.title,
						path: chunk.path,
						url: chunk.url,
						access: chunk.access,
						license_status: chunk.licenseStatus,
						ingest_policy: chunk.ingestPolicy,
						snippet: makeSnippet(chunk.text, params.query, 500),
					})),
				},
			};
		},
	}), searchSchema, result => ({ data: result.details })));

	pi.registerTool({
		name: "kb_read",
		label: "Software KB Page",
		exposure: "deferred",
		description: "Read one privately indexed software-book page found by kb_search. Page numbers are physical PDF pages, not printed book labels. Never implies complete books or verified editions.",
		promptSnippet: "Read a cited private software-KB page after kb_search.",
		parameters: Type.Object({
			source_id: Type.String({ minLength: 1, maxLength: 200, description: "Source id from kb_search." }),
			page: Type.Integer({ minimum: 1, maximum: 10000, description: "Physical PDF page number from kb_search." }),
			file: Type.Optional(Type.String({ maxLength: 255, description: "PDF filename, needed only if multiple indexed copies share the source id." })),
			max_chars: Type.Optional(Type.Integer({ minimum: 200, maximum: 12000, description: "Maximum page text characters; default 6000." })),
		}),
		async execute(_id, params) {
			const corpus = loadPrivateCorpus(kbRoot);
			const matches = corpus.documents.filter((doc) => doc.status === "indexed" && doc.source_id === params.source_id && (!params.file || doc.file === params.file));
			if (matches.length !== 1) throw new Error(matches.length ? "Multiple indexed copies; specify file from kb_search." : `No current indexed copy for this source. ${privateStatus(corpus)}`);
			const doc = matches[0];
			const page = doc.pages.find((value) => value.page === params.page);
			if (!page) throw new Error("Page has no indexed text or is outside this PDF. Use kb_sources to inspect local coverage.");
			const limit = Math.min(12000, Math.max(200, params.max_chars ?? 6000));
			const text = page.text.slice(0, limit);
			const path = join(corpusRoot, "pdf-downloads", doc.file);
			const truncated = text.length < page.text.length;
			return {
				content: [{ type: "text", text: `${doc.source_id} — PDF page ${page.page}\npath: ${path}\nextraction: ${doc.method}; private local text; completeness/edition/rights unverified.${doc.note ? ` ${doc.note}` : ""}\n\n${text}${truncated ? "\n[Page text truncated; raise max_chars, up to 12000.]" : ""}` }],
				details: { kb_root: kbRoot, kind: "document_page", source_id: doc.source_id, page: page.page, path, method: doc.method,
					note: doc.note, access: "private_local_text", truncated, total_chars: page.text.length, text },
			};
		},
	});

	pi.registerTool({
		name: "kb_sources",
		label: "Software KB Sources",
		exposure: "deferred",
		description: "List software-engineering sources, catalog access policies, and actual private local indexing status. Online availability and local page counts never establish book completeness.",
		promptSnippet: "List software KB source catalog and access status.",
		promptGuidelines: ["Use kb_sources to inspect which software-engineering classics are full-text/public-web versus metadata-only."],
		parameters: Type.Object({
			access: Type.Optional(Type.String({ description: "Optional access filter, e.g. metadata_only, full_text_public_web, public_web." })),
			tag: Type.Optional(Type.String({ description: "Optional tag filter, e.g. architecture, testing, sre." })),
		}),
		async execute(_toolCallId, params) {
			const manifest = readManifest(kbRoot);
			const privateCorpus = loadPrivateCorpus(kbRoot);
			const access = params.access?.trim().toLowerCase();
			const tag = params.tag?.trim().toLowerCase();
			const sources = manifest.sources.filter((source) => {
				if (access && source.access?.toLowerCase() !== access) return false;
				if (tag && !(source.tags ?? []).some((value) => value.toLowerCase() === tag)) return false;
				return true;
			});
			const text = [
				`Software KB sources (${sources.length}/${manifest.sources.length})`,
				`KB root: ${kbRoot}`,
				privateStatus(privateCorpus),
				manifest.selection_method ? `Selection: ${manifest.selection_method}` : undefined,
				manifest.runtime_policy ? `Policy: ${manifest.runtime_policy}` : undefined,
				"",
				...sources.map((source, index) =>
					[
						`${index + 1}. ${source.title} (${source.id})`,
						`   authors: ${(source.authors ?? []).join(", ")}`,
						`   catalog access: ${source.access ?? "unknown"}`,
						...privateCorpus.documents.filter((doc) => doc.source_id === source.id).map((doc) =>
							`   local: ${doc.file} | ${doc.status} | ${doc.pages.length}/${doc.page_count} PDF pages indexed | ${doc.method ?? "no extraction"}${doc.note ? ` | ${doc.note}` : ""}${doc.error ? ` | ${doc.error}` : ""}`),
						`   ingest: ${source.ingest_policy ?? "unknown"}`,
						`   license: ${source.license_status ?? "unknown"}`,
						`   tags: ${(source.tags ?? []).join(", ")}`,
						source.canonical_url ? `   url: ${source.canonical_url}` : undefined,
					]
						.filter(Boolean)
						.join("\n"),
				),
			]
				.filter((line) => line !== undefined)
				.join("\n");

			return {
				content: [{ type: "text", text }],
				details: { kb_root: kbRoot, private_index: privateCorpus.state, warning: privateCorpus.warning,
					sources: sources.map((source) => ({ ...source, local_documents: documentStatus(privateCorpus).filter((doc) => doc.source_id === source.id) })) },
			};
		},
	});

	pi.registerCommand("kb-search", {
		description: "Ask pi to search the software engineering classics KB",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				ctx.ui.notify("Usage: /kb-search <query>", "info");
				return;
			}
			pi.sendUserMessage(`Search the software engineering classics KB for: ${query}\n\nUse kb_search first. Cite source ids, access status, and URLs/paths. If a source is metadata-only, say so.`, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		},
	});

	pi.registerCommand("kb-sources", {
		description: "Ask pi to list the software engineering classics KB source catalog",
		handler: async (args, ctx) => {
			const filter = args.trim();
			pi.sendUserMessage(`List the software engineering classics KB sources${filter ? ` filtered by ${filter}` : ""}. Use kb_sources and include access/ingest status.`, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		},
	});
}
