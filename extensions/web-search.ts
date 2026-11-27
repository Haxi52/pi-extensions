/**
 * web-search - Web search and page fetch. Primary engine: a private SearXNG
 * JSON API (set SEARXNG_URL, e.g. http://127.0.0.1:8080); fallback: the
 * DuckDuckGo HTML endpoint.
 *
 * Ported from the C# WebTools in Haxi52/Chatbot (DuckDuckGoSearch + WebGet),
 * reworked for pi: SearXNG results come from a stable JSON API (and
 * unresponsive upstream engines are reported instead of silently dropped),
 * the DDG `html.duckduckgo.com/html/` markup is parsed without
 * a DOM, the `//duckduckgo.com/l/?uddg=…` redirect wrappers are unwrapped to the
 * real target URL, and pages are flattened to readable text.
 *
 * Load:
 *   pi -e ./extensions/web-search.ts
 * or copy into ~/.pi/agent/extensions/ for auto-discovery.
 * Set SEARXNG_URL to enable the SearXNG engine (unset => DDG only).
 *
 * Distribution:
 *   Published as a pi package: https://github.com/Haxi52/pi-extensions
 *   Install on other machines: pi install git:github.com/Haxi52/pi-extensions
 *   Updates: pi update --extensions
 *
 * Tools:
 *   web_search { query, limit? }  - web search, returns title/snippet/url
 *   web_fetch  { url }            - GET a URL, return readable page text
 *
 * Commands:
 *   /websearch <query>            - human-facing search, top results in a notify
 *
 * Engine order: SearXNG (if SEARXNG_URL is set) -> DuckDuckGo. A failing
 * engine goes on a 10-minute cooldown and the next one is tried; errors name
 * every engine's failure. SearXNG partial coverage is reported as
 * "engines not answered: …" rather than treated as failure.
 * Limits: web_fetch output is truncated to 50KB / 2000 lines (pi defaults);
 * web_search returns at most 20 results (default 8). Requests time out at 20s.
 */

import { Type } from "typebox";
import {
	defineTool,
	truncateHead,
	formatSize,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

interface SearchOutcome {
	results: SearchResult[];
	/** Name of the engine that produced the results. */
	engine: string;
	/** "engine (reason)" for upstream engines that did not answer. */
	degraded: string[];
}

const UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	middot: "·",
	bull: "•",
	copy: "©",
	reg: "®",
	trade: "™",
	deg: "°",
	times: "×",
	divide: "÷",
};

function decodeEntities(input: string): string {
	return input
		.replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(Number(dec)))
		.replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => safeCodePoint(parseInt(hex, 16)))
		.replace(/&([a-z][a-z0-9]*);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function safeCodePoint(cp: number): string {
	try {
		return String.fromCodePoint(cp);
	} catch {
		return "";
	}
}

/** Strip inline tags, decode entities, collapse whitespace. For titles/snippets. */
function inlineText(html: string): string {
	return decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** SearXNG instance base URL; unset/empty => the SearXNG engine is disabled. */
const searxngUrl = () => (process.env.SEARXNG_URL ?? "").replace(/\/+$/, "");

/**
 * Parse a SearXNG /search?format=json body. Throws on non-JSON (an HTML
 * captcha/403 page from the instance's own limiter) so search() falls through
 * to the next engine. Snippet field is `content` (verified against a live
 * instance). Zero results is NOT an error here — see search().
 */
export function parseSearxngResults(text: string, limit: number): SearchOutcome {
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch {
		throw new Error("SearXNG returned a non-JSON response (limiter challenge page or 403?)");
	}
	const d = doc as {
		results?: Array<{ title?: unknown; url?: unknown; content?: unknown }>;
		unresponsive_engines?: Array<[string, string] | unknown>;
	};

	const outcome: SearchOutcome = { results: [], engine: "SearXNG", degraded: [] };
	for (const entry of Array.isArray(d.unresponsive_engines) ? d.unresponsive_engines : []) {
		if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
			outcome.degraded.push(`${entry[0]} (${entry[1]})`);
		}
	}

	const seen = new Set<string>();
	for (const r of Array.isArray(d.results) ? d.results : []) {
		const url = typeof r?.url === "string" ? r.url : "";
		const title = typeof r?.title === "string" ? r.title.trim() : "";
		// require a real host: some engines emit redirect stubs like "http:///go/v1/…"
		if (!/^https?:\/\/[^/]/i.test(url) || !title || seen.has(url)) continue;
		seen.add(url);
		outcome.results.push({ title, url, snippet: typeof r.content === "string" ? r.content : "" });
		if (outcome.results.length >= limit) break;
	}
	return outcome;
}

interface Engine {
	name: string;
	/** true => response is JSON; skip HTML parsing, send Accept: application/json. */
	json?: boolean;
	url(query: string): string;
	parse(text: string, limit: number): SearchOutcome;
}

const ENGINES: Engine[] = (() => {
	const list: Engine[] = [];
	if (searxngUrl()) {
		list.push({
			name: "SearXNG",
			json: true,
			url: (q) =>
				`${searxngUrl()}/search?q=${encodeURIComponent(q)}&format=json&categories=general&safesearch=2&language=en`,
			parse: parseSearxngResults,
		});
	}
	list.push({
		name: "DuckDuckGo",
		url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
		parse: (text, limit) => ({ engine: "DuckDuckGo", degraded: [], results: parseDuckDuckGoResults(text, limit) }),
	});
	return list;
})();

/** engine name -> epoch ms until which the engine is skipped after a failure. */
const skipUntil = new Map<string, number>();
const COOLDOWN_MS = 10 * 60_000;

/** Flatten a whole document to readable text: drop scripts/styles, keep block breaks. */
export function htmlToText(html: string): string {
	let s = html
		.replace(/<head[\s\S]*?<\/head>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ");
	s = s.replace(
		/<\/?(p|div|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|nav|blockquote|pre|figure|figcaption)[^>]*>/gi,
		"\n",
	);
	s = s.replace(/<br\s*\/?>/gi, "\n");
	s = s.replace(/<[^>]+>/g, "");
	return decodeEntities(s)
		.split("\n")
		.map((line) => line.replace(/[\t \u00a0]+/g, " ").trim())
		.filter((line) => line.length > 0)
		.join("\n");
}

/** DDG wraps every outbound link in //duckduckgo.com/l/?uddg=<encoded>&rut=<hash>. */
function unwrapDdgLink(href: string): string {
	let url = href.replace(/&amp;/g, "&");
	const at = url.indexOf("uddg=");
	if (at >= 0) {
		url = url.slice(at + 5);
		const amp = url.indexOf("&");
		if (amp >= 0) url = url.slice(0, amp);
		try {
			url = decodeURIComponent(url);
		} catch {
			/* leave as-is if malformed */
		}
	} else if (url.startsWith("//")) {
		url = `https:${url}`;
	}
	return url;
}

export function parseDuckDuckGoResults(html: string, limit: number): SearchResult[] {
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	// Each result block starts at its title anchor: <a rel="nofollow" class="result__a" href="…">
	for (const block of html.split('class="result__a"').slice(1)) {
		const href = /href="([^"]+)"/.exec(block);
		if (!href) continue;
		const url = unwrapDdgLink(href[1]);
		if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;

		const titleEnd = block.indexOf("</a>", href.index + href[1].length);
		if (titleEnd < 0) continue;
		const title = inlineText(block.slice(block.indexOf(">", href.index + href[1].length) + 1, titleEnd));
		if (!title) continue;

		let snippet = "";
		const snip = block.indexOf('class="result__snippet"');
		if (snip >= 0) {
			const from = block.indexOf(">", snip) + 1;
			const to = block.indexOf("</a>", from);
			if (to > from) snippet = inlineText(block.slice(from, to));
		}

		seen.add(url);
		results.push({ title, url, snippet });
		if (results.length >= limit) break;
	}
	return results;
}

async function httpGetText(url: string, signal?: AbortSignal, timeoutMs = 20_000, json = false): Promise<string> {
	const res = await fetch(url, {
		redirect: "follow",
		signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
		headers: {
			Accept: json ? "application/json" : "text/html,application/xhtml+xml,*/*",
			"Accept-Language": "en-US,en;q=0.9",
			"User-Agent": UA,
		},
	});
	if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
	return await res.text();
}

/**
 * Try engines in order (SearXNG if SEARXNG_URL is set, then DuckDuckGo),
 * skipping engines on cooldown. A zero-result response counts as a failure
 * (with the unresponsive-engine list quoted when present) and falls through;
 * results WITH a non-empty degraded list are a good answer, just thin.
 */
async function search(query: string, limit: number, signal?: AbortSignal): Promise<SearchOutcome> {
	const failures: string[] = [];
	for (const engine of ENGINES) {
		const until = skipUntil.get(engine.name);
		if (until && Date.now() < until) {
			failures.push(`${engine.name}: on cooldown for ${Math.ceil((until - Date.now()) / 60_000)} more min`);
			continue;
		}
		try {
			const text = await httpGetText(engine.url(query), signal, 20_000, engine.json);
			const outcome = engine.parse(text, limit);
			if (!outcome.results.length) {
				const why = outcome.degraded.length
					? `engines not answered: ${outcome.degraded.join(", ")}`
					: "rate limit or challenge page";
				throw new Error(`no results (${why})`);
			}
			return outcome;
		} catch (err) {
			if (signal?.aborted) throw err; // caller cancelled, not the engine's fault
			skipUntil.set(engine.name, Date.now() + COOLDOWN_MS);
			failures.push(`${engine.name}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	throw new Error(
		`all search engines failed — ${failures.join("; ")}. Retry shortly, or use web_fetch on a known URL.`,
	);
}

function formatResults(outcome: SearchOutcome): string {
	const body = outcome.results
		.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
		.join("\n");
	let footer = `served by: ${outcome.engine}`;
	if (outcome.degraded.length) footer += `\nengines not answered: ${outcome.degraded.join(", ")}`;
	return `${body}\n\n[${footer}]`;
}

const SearchParams = Type.Object({
	query: Type.String({ description: "Search query" }),
	limit: Type.Optional(Type.Number({ description: "Max results, 1-20 (default 8)" })),
});

const webSearchTool = defineTool({
	name: "web_search",
	label: "Web search",
	description:
		"Search the web (SearXNG instance if SEARXNG_URL is set, else DuckDuckGo) and return titles, URLs and snippets. " +
		"For current information: releases, library docs, error messages, news, anything not in the local repo. " +
		"Use web_fetch on a result URL to read the full page. " +
		"If the output lists 'engines not answered', coverage may be thin — say so when it matters.",
	promptSnippet: "Search the web for current information",
	promptGuidelines: [
		"Use web_search for facts that may be newer than your knowledge cutoff (library versions, APIs, CVEs, prices, events) instead of guessing.",
		"Use web_fetch on the most promising web_search result URL when a snippet is not enough to answer.",
		"If web_search output ends with 'engines not answered: …', tell the user coverage was partial instead of assuming the top hit is all there is.",
	],
	parameters: SearchParams,

	async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
		const limit = Math.max(1, Math.min(20, Math.round(params.limit ?? 8)));
		const outcome = await search(params.query, limit, signal);
		return {
			content: [{ type: "text" as const, text: formatResults(outcome) }],
			details: { results: outcome.results, engine: outcome.engine, degraded: outcome.degraded },
		};
	},

	renderCall(args, theme, context) {
		const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		text.setText(
			theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", `"${args.query ?? ""}"`),
		);
		return text;
	},

	renderResult(result, { expanded, isPartial }, theme, context) {
		if (isPartial) return new Text(theme.fg("muted", "searching…"), 0, 0);
		const results = (result.details?.results ?? []) as SearchResult[];
		const engine = result.details?.engine as string | undefined;
		const degraded = (result.details?.degraded ?? []) as string[];
		if (!results.length) return new Text(theme.fg("warning", "no results"), 0, 0);
		let out = theme.fg("success", `${results.length} result${results.length === 1 ? "" : "s"}`) + theme.fg("dim", ` via ${engine ?? "web"}`);
		if (!expanded) {
			return new Text(
				out + ` ${theme.fg("muted", results[0].title)} ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`,
				0,
				0,
			);
		}
		for (const [i, r] of results.entries()) {
			out += `\n${theme.fg("accent", `${i + 1}. ${r.title}`)}\n  ${theme.fg("muted", r.url)}`;
			if (r.snippet) out += `\n  ${theme.fg("dim", r.snippet)}`;
		}
		if (degraded.length) out += `\n${theme.fg("warning", `engines not answered: ${degraded.join(", ")}`)}`;
		return new Text(out, 0, 0);
	},
});

const FetchParams = Type.Object({
	url: Type.String({ description: "Absolute http(s) URL to fetch" }),
});

const webFetchTool = defineTool({
	name: "web_fetch",
	label: "Web fetch",
	description:
		"HTTP GET a URL and return the page as readable text (scripts/styles removed, entities decoded). " +
		"Output is truncated to 50KB / 2000 lines. Use after web_search to read a result in full.",
	promptSnippet: "Fetch a URL and read it as text",
	parameters: FetchParams,

	async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
		const url = params.url.trim().replace(/^@/, "");
		if (!/^https?:\/\//i.test(url)) throw new Error(`url must be absolute http(s): ${params.url}`);
		const html = await httpGetText(url, signal, 30_000);
		const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
		const title = titleMatch ? inlineText(titleMatch[1]) : "";
		const body = htmlToText(html);
		const truncation = truncateHead(body, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
		let text = `${title ? `# ${title}\n${url}\n` : url}\n${truncation.content}`;
		if (truncation.truncated) {
			text += `\n\n[Truncated: ${truncation.outputLines} of ${truncation.totalLines} lines, ${formatSize(
				truncation.outputBytes,
			)} of ${formatSize(truncation.totalBytes)}. Narrow the request or use a more specific URL.]`;
		}
		return {
			content: [{ type: "text" as const, text }],
			details: { url, title, truncated: truncation.truncated, lines: truncation.totalLines },
		};
	},

	renderCall(args, theme, context) {
		const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		text.setText(theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("muted", args.url ?? ""));
		return text;
	},

	renderResult(result, { isPartial }, theme) {
		if (isPartial) return new Text(theme.fg("muted", "fetching…"), 0, 0);
		if (result.isError) {
			return new Text(theme.fg("error", String(result.content?.[0]?.text ?? "fetch failed")), 0, 0);
		}
		const d = (result.details ?? {}) as { url?: string; title?: string; lines?: number; truncated?: boolean };
		return new Text(
			theme.fg("success", `\u2713 ${d.title || d.url || "fetched"}`) +
				theme.fg("dim", ` (${d.lines ?? 0} lines${d.truncated ? ", truncated" : ""})`),
			0,
			0,
		);
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(webSearchTool);
	pi.registerTool(webFetchTool);

	pi.registerCommand("websearch", {
		description: "Search the web and show the top results",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				ctx.ui.notify("Usage: /websearch <query>", "warning");
				return;
			}
			try {
				const outcome = await search(query, 5, ctx.signal);
				ctx.ui.notify(formatResults(outcome), "info");
			} catch (err) {
				ctx.ui.notify(`web search failed: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});
}
