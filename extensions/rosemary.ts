/**
 * rosemary - a pi provider for the ~/launch model router, with thinking levels.
 *
 * pi's built-in llama.cpp provider speaks to the same router, but it maps Qwen
 * thinking to a boolean: it reads `/props`, looks for `enable_thinking`, and then
 * offers only `off` and `medium`. And it asks `/props` only for models that are
 * already loaded, so a cold model is cached with thinking off.
 *
 * The router under ~/launch takes OpenAI's `reasoning_effort` per request
 * (`none | low | medium | high | xhigh`), and it answers
 * `GET /llamacpp/props?model=<id>&autoload=false` for cold presets too, so this
 * provider knows each model's levels before its first request and offers the whole
 * ladder.  The router namespaces its surfaces by standard: the catalog and props
 * live under `/llamacpp`, completions under `/v1`.
 *
 * Endpoint (all optional):
 *   ROSEMARY_BASE_URL   router URL, default http://127.0.0.1:8088
 *   ROSEMARY_API_KEY    key for a listener that requires one, default none
 *
 * No `/login` is needed for the local listener; `/login rosemary` stores another
 * URL or key, and `modelOverrides` in `~/.pi/agent/models.json` still applies.
 *
 * Tools: none. Models appear in `/model` as `rosemary/<router id>`, and
 * `/thinking` shows the levels the model's own chat template declares.
 */

import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import type { Model, Provider, RefreshModelsContext, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "rosemary";
const PROVIDER_NAME = "Rosemary";
const DEFAULT_BASE_URL = "http://127.0.0.1:8088";
const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"];

interface RouterModelInfo {
	id: string;
	name: string;
	status: { value: string; failed?: boolean };
	source?: string;
	modalities: string[];
	contextWindow?: number;
}

interface RouterProps {
	chat_template?: string;
	n_ctx?: number;
}

function normalizeBaseUrl(value: string): string {
	const url = new URL(value.trim());
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Rosemary router URL must use http or https");
	}
	url.hash = "";
	url.search = "";
	url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") || "/";
	return url.toString().replace(/\/$/, "");
}

/**
 * Efforts the model will accept. The router answers a cold preset with the bare
 * `enable_thinking` marker, which is all the registry knows; a running server
 * answers with its real template, whose accepted-effort list we read.
 */
function thinkingEfforts(template: string | undefined): string[] {
	if (!template?.includes("enable_thinking")) return [];
	if (!template.includes("reasoning_effort")) return DEFAULT_EFFORTS;
	const declared = /not in\s*\(([^)]*)\)/.exec(template)?.[1];
	if (!declared) return DEFAULT_EFFORTS;
	const names = new Set([...declared.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2]));
	// A template that folds `high` into `xhigh` still accepts `high`: the server maps it.
	const accepted = DEFAULT_EFFORTS.filter((effort) =>
		effort === "high" ? names.has("high") || names.has("xhigh") : names.has(effort),
	);
	return accepted.length ? accepted : DEFAULT_EFFORTS;
}

function thinkingLevelMap(efforts: string[]): ThinkingLevelMap {
	const has = (effort: string) => efforts.includes(effort);
	return {
		off: "none",
		minimal: null,
		low: has("low") ? "low" : null,
		medium: has("medium") ? "medium" : null,
		high: has("high") ? "high" : null,
		xhigh: has("xhigh") ? "xhigh" : null,
		max: null,
	};
}

/** Loaded and sleeping models answer; a cold preset answers only when the router can start it. */
function isSelectable(info: RouterModelInfo): boolean {
	if (info.status.value === "loaded" || info.status.value === "sleeping") return true;
	return info.status.value === "unloaded" && !info.status.failed && info.source === "preset";
}

class RosemaryClient {
	readonly baseUrl: string;
	private apiKey?: string;

	constructor(baseUrl: string, apiKey?: string) {
		this.baseUrl = normalizeBaseUrl(baseUrl);
		this.apiKey = apiKey;
	}

	private async request(path: string, signal: AbortSignal): Promise<unknown> {
		const headers = new Headers();
		if (this.apiKey) headers.set("Authorization", `Bearer ${this.apiKey}`);
		let response: Response;
		try {
			response = await fetch(`${this.baseUrl}${path}`, {
				headers,
				signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
			});
		} catch (error) {
			if (signal.aborted) throw error;
			const cause = error instanceof Error ? (error.cause ?? error.message) : String(error);
			throw new Error(`Could not reach the router at ${this.baseUrl}: ${cause}`);
		}
		const payload = await response.json().catch(() => undefined);
		if (!response.ok) {
			const message = (payload as { error?: { message?: string } } | undefined)?.error?.message;
			throw new Error(message ?? `router returned HTTP ${response.status}`);
		}
		return payload;
	}

	async list(signal: AbortSignal): Promise<RouterModelInfo[]> {
		const payload = (await this.request("/llamacpp/models", signal)) as { data?: unknown } | undefined;
		const data = Array.isArray(payload?.data) ? payload.data : undefined;
		if (!data) throw new Error("router returned an invalid model catalog");
		const models: RouterModelInfo[] = [];
		for (const entry of data) {
			const item = entry as Record<string, any>;
			if (typeof item.id !== "string" || typeof item.status?.value !== "string") continue;
			models.push({
				id: item.id,
				name: typeof item.name === "string" ? item.name : item.id,
				status: { value: item.status.value, failed: item.status.failed === true },
				source: typeof item.source === "string" ? item.source : undefined,
				modalities: Array.isArray(item.architecture?.input_modalities)
					? item.architecture.input_modalities.filter((m: unknown) => typeof m === "string")
					: ["text"],
				contextWindow: typeof item.meta?.n_ctx === "number" ? item.meta.n_ctx : undefined,
			});
		}
		return models;
	}

	async props(model: string, signal: AbortSignal): Promise<RouterProps> {
		const query = new URLSearchParams({ model, autoload: "false" });
		return ((await this.request(`/llamacpp/props?${query}`, signal)) ?? {}) as RouterProps;
	}
}

async function modelFromRouter(
	client: RosemaryClient,
	info: RouterModelInfo,
	cachedContextWindow: number | undefined,
	signal: AbortSignal,
): Promise<Model<"openai-completions">> {
	const template = await client
		.props(info.id, signal)
		.then((props) => props.chat_template)
		.catch(() => undefined);
	const efforts = thinkingEfforts(template);
	const contextWindow = info.contextWindow ?? cachedContextWindow ?? 128_000;
	return {
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: `${client.baseUrl}/v1`,
		reasoning: efforts.length > 0,
		...(efforts.length ? { thinkingLevelMap: thinkingLevelMap(efforts) } : {}),
		input: info.modalities.includes("image") ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: contextWindow,
		compat: {
			supportsStore: false,
			supportsStrictMode: false,
			supportsReasoningEffort: true,
			supportsUsageInStreaming: true,
			maxTokensField: "max_tokens",
			thinkingFormat: "openai",
			thinkingTokenBudgetField: "thinking_budget_tokens",
		},
	};
}

function createRosemaryProvider(): { provider: Provider<"openai-completions">; setBaseUrl: (url: string) => void } {
	let models: Model<"openai-completions">[] = [];
	let baseUrl = DEFAULT_BASE_URL;

	const clientFor = (apiKey?: string) => new RosemaryClient(baseUrl, apiKey);

	const provider: Provider<"openai-completions"> = {
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		get baseUrl() {
			return `${baseUrl}/v1`;
		},

		auth: {
			apiKey: {
				name: "Rosemary router",
				login: async (interaction) => {
					const entered = await interaction.prompt({
						type: "text",
						message: "Router URL",
						placeholder: process.env.ROSEMARY_BASE_URL ?? baseUrl,
					});
					baseUrl = normalizeBaseUrl(entered.trim() || baseUrl);
					const key = (
						await interaction.prompt({ type: "secret", message: "API key (optional, leave empty when the listener needs none)" })
					).trim();
					await clientFor(key || undefined).list(interaction.signal);
					return {
						type: "api_key",
						key: key || undefined,
						env: { ROSEMARY_BASE_URL: baseUrl, ...(key ? { ROSEMARY_API_KEY: key } : {}) },
					};
				},
				check: async ({ ctx, credential }) => {
					const configured = credential?.env?.ROSEMARY_BASE_URL ?? (await ctx.env("ROSEMARY_BASE_URL"))?.trim();
					return { type: "api_key", source: configured ? "configured router" : `default router (${DEFAULT_BASE_URL})` };
				},
				resolve: async ({ ctx, credential }) => {
					const configured = credential?.env?.ROSEMARY_BASE_URL ?? (await ctx.env("ROSEMARY_BASE_URL"))?.trim();
					if (configured) baseUrl = normalizeBaseUrl(configured);
					const key = credential?.key ?? (await ctx.env("ROSEMARY_API_KEY"))?.trim();
					return {
						auth: { apiKey: key || "local", baseUrl: `${baseUrl}/v1` },
						env: { ...credential?.env, ROSEMARY_BASE_URL: baseUrl },
						source: credential ? "stored credential" : configured ? "ROSEMARY_BASE_URL" : "default router",
					};
				},
			},
		},

		getModels: () => models,

		refreshModels: async (context: RefreshModelsContext) => {
			const cached = new Map<string, number>();
			if (context.stored) {
				const restored = context.stored.models.filter(
					(model) => model.provider === PROVIDER_ID && model.type !== "classifier" && model.api === "openai-completions",
				) as Model<"openai-completions">[];
				for (const model of restored) cached.set(model.id, model.contextWindow);
				if (
					!(await context.publish({
						update: () => {
							models = restored;
						},
					}))
				) {
					return;
				}
			}
			if (!context.allowNetwork || context.signal.aborted) return;

			const credential = context.credential?.type === "api_key" ? context.credential : undefined;
			const client = clientFor(credential?.key ?? credential?.env?.ROSEMARY_API_KEY);
			const catalog = (await client.list(context.signal)).filter(isSelectable);
			const refreshed = await Promise.all(
				catalog.map((info) => modelFromRouter(client, info, cached.get(info.id), context.signal)),
			);
			if (context.signal.aborted) return;

			await context.publish({
				persist: { models: refreshed, checkedAt: Date.now() },
				update: () => {
					models = refreshed;
				},
			});
		},

		stream: (model, context, options) => stream(model, context, options),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
	};

	return { provider, setBaseUrl: (url: string) => (baseUrl = normalizeBaseUrl(url)) };
}

export default function (pi: ExtensionAPI) {
	const { provider, setBaseUrl } = createRosemaryProvider();
	const configured = process.env.ROSEMARY_BASE_URL?.trim();
	if (configured) setBaseUrl(configured);
	pi.registerProvider(provider);
}
