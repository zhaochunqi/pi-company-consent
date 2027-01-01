import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_ENTRY = "company-consent-state";
const STATUS_KEY = "company-consent";
const ASK_STATUS_KEY = "company-consent-ask";
const ASK_TIMEOUT_MS = 180_000;
const CHANNEL_SECTION = "session-channel";

export interface ChannelPromptConfig {
	personal?: string;
	company?: string;
}

export interface ConsentConfig {
	/** Provider holding the routing-group models (Pi provider id). */
	provider: string;
	/** Model id a PERSONAL session selects by default. */
	personalModel: string;
	/** Model id a COMPANY session selects by default. */
	companyModel: string;
	/** Glob patterns over model ids (of `provider`) that mark a model as a company model. */
	companyMatch: string[];
	/** Optional overrides for the text injected into the session-channel prompt section. */
	channelPrompt?: ChannelPromptConfig;
}

export const DEFAULT_CONFIG: ConsentConfig = {
	provider: "magpie",
	personalModel: "group/personal",
	companyModel: "group/company-first",
	companyMatch: ["group/company-first"],
};

export type Channel = "personal" | "company";

export interface ChannelState {
	channel: Channel;
	originalTools: string[];
}

export interface ConsentFlags {
	personal?: boolean;
	company?: boolean;
}

export interface ParsedFlags {
	explicit: boolean;
	state: ChannelState;
	error?: string;
}

interface StoredEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const list = value.filter((item): item is string => typeof item === "string" && item.length > 0);
	return list.length === value.length ? list : undefined;
}

function channelPromptConfig(value: unknown): ChannelPromptConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	const result: ChannelPromptConfig = {};
	if (typeof input.personal === "string" && input.personal.trim()) result.personal = input.personal;
	if (typeof input.company === "string" && input.company.trim()) result.company = input.company;
	return Object.keys(result).length > 0 ? result : undefined;
}

/** Merge a parsed JSON config over the built-in defaults, ignoring wrong-typed fields. */
export function normalizeConfig(raw: unknown): ConsentConfig {
	const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const provider = typeof input.provider === "string" && input.provider ? input.provider : DEFAULT_CONFIG.provider;
	const personalModel =
		typeof input.personalModel === "string" && input.personalModel
			? input.personalModel
			: DEFAULT_CONFIG.personalModel;
	const companyModel =
		typeof input.companyModel === "string" && input.companyModel ? input.companyModel : DEFAULT_CONFIG.companyModel;
	const companyMatch = stringList(input.companyMatch) ?? [...DEFAULT_CONFIG.companyMatch];
	const channelPrompt = channelPromptConfig(input.channelPrompt);
	return {
		provider,
		personalModel,
		companyModel,
		companyMatch: [...companyMatch],
		...(channelPrompt ? { channelPrompt } : {}),
	};
}

function channelPromptText(config: ConsentConfig, channel: Channel): string {
	const override = config.channelPrompt?.[channel];
	if (typeof override === "string" && override.trim()) return override;
	return `Session channel: ${channel.toUpperCase()}`;
}

/** Where the config file lives: `PI_COMPANY_CONSENT_CONFIG`, else `<agent-dir>/company-consent.json`. */
export function configPath(env: Record<string, string | undefined> = process.env): string {
	if (env.PI_COMPANY_CONSENT_CONFIG) return env.PI_COMPANY_CONSENT_CONFIG;
	const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "company-consent.json");
}

export function loadConfig(path: string): { config: ConsentConfig; error?: string } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: normalizeConfig(undefined) };
		const message = error instanceof Error ? error.message : String(error);
		return { config: normalizeConfig(undefined), error: `Could not read ${path}: ${message}.` };
	}
	try {
		return { config: normalizeConfig(JSON.parse(text)) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { config: normalizeConfig(undefined), error: `Invalid JSON in ${path}: ${message}.` };
	}
}

export function globMatches(pattern: string, value: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/gu, ".*");
	return new RegExp(`^${escaped}$`, "u").test(value);
}

/** True when the model is served by a company-side route, per the configured patterns. */
export function isCompanyModel(config: ConsentConfig, provider: string, id: string): boolean {
	if (provider !== config.provider) return false;
	return config.companyMatch.some((pattern) => globMatches(pattern, id));
}

/**
 * A COMPANY session may use any model (company or personal); a PERSONAL session
 * may use anything that is not a company model.
 */
export function modelPermitted(config: ConsentConfig, channel: Channel, provider: string, id: string): boolean {
	if (channel === "company") return true;
	return !isCompanyModel(config, provider, id);
}

/** True when Pi was started with an explicit `--model <pattern>` flag. */
export function hasStartupModelArg(argv: string[] = process.argv): boolean {
	for (const arg of argv) {
		if (arg === "--") return false;
		if (arg === "--model") return true;
	}
	return false;
}

export function personalState(originalTools: string[]): ChannelState {
	return { channel: "personal", originalTools: [...originalTools] };
}

export function companyState(originalTools: string[]): ChannelState {
	return { channel: "company", originalTools: [...originalTools] };
}

export function parseFlags(flags: ConsentFlags, originalTools: string[]): ParsedFlags {
	const explicit = Boolean(flags.personal || flags.company);
	const personal = personalState(originalTools);
	if (flags.personal && flags.company) {
		return { explicit: true, state: personal, error: "Choose only one of --personal or --company." };
	}
	if (flags.company) return { explicit: true, state: companyState(originalTools) };
	return { explicit, state: personal };
}

/** The latest marker wins, so an explicit /company upgrade can override an earlier personal marker. */
export function restoreState(entries: StoredEntry[], fallbackTools: string[]): ChannelState | undefined {
	let restored: ChannelState | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== STATE_ENTRY || !entry.data) continue;
		const data = entry.data as Partial<ChannelState>;
		if (data.channel === "personal") restored = personalState(data.originalTools ?? fallbackTools);
		if (data.channel === "company") restored = companyState(data.originalTools ?? fallbackTools);
	}
	return restored;
}

export function hasConversation(entries: StoredEntry[]): boolean {
	return entries.some((entry) => entry.type === "message" || entry.type === "custom_message");
}

/** Names that only carry an old channel marker and no user title. */
export function isMarkerOnlyName(name: string | undefined): boolean {
	return Boolean(name && /^\[(?:COMPANY|PERSONAL)\]$/u.test(name.trim()));
}

function modelIdFor(config: ConsentConfig, channel: Channel): string {
	return channel === "company" ? config.companyModel : config.personalModel;
}

export interface CompanyConsentOptions {
	config?: ConsentConfig;
	configError?: string;
}

export default function companyConsent(pi: ExtensionAPI, options: CompanyConsentOptions = {}): void {
	let config: ConsentConfig;
	let configError = options.configError;
	if (options.config) {
		config = normalizeConfig(options.config);
	} else {
		const loaded = loadConfig(configPath());
		config = loaded.config;
		configError = loaded.error;
	}

	pi.registerFlag("personal", {
		description: "Use the personal-only route without a consent prompt",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("company", {
		description: "Authorize the company-first route for this session",
		type: "boolean",
		default: false,
	});

	let activeState = personalState([]);
	let applying = false;

	function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	}

	function render(ctx: ExtensionContext): void {
		if (ctx.hasUI) {
			const company = activeState.channel === "company";
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg(company ? "warning" : "success", company ? "COMPANY" : "PERSONAL"),
			);
		}
	}

	async function setChannelModel(ctx: ExtensionContext, channel: Channel): Promise<boolean> {
		const id = modelIdFor(config, channel);
		const model = ctx.modelRegistry.find(config.provider, id);
		if (!model) {
			notify(ctx, `Model ${config.provider}/${id} is unavailable.`, "error");
			return false;
		}
		const ok = await pi.setModel(model);
		if (!ok) notify(ctx, `Could not select ${config.provider}/${id}.`, "error");
		return ok;
	}

	async function applyState(ctx: ExtensionContext, requested: ChannelState, persist: boolean, keepModel = false): Promise<boolean> {
		applying = true;
		try {
			let next = companyState(requested.originalTools);
			if (requested.channel === "personal") next = personalState(requested.originalTools);
			let applied = true;
			if (!keepModel) {
				if (next.channel === "company" && !(await setChannelModel(ctx, "company"))) {
					next = personalState(requested.originalTools);
					applied = false;
					persist = false;
				}
				if (next.channel === "personal") {
					await setChannelModel(ctx, "personal");
				}
			}
			pi.setActiveTools(next.originalTools);
			activeState = next;
			render(ctx);
			if (persist) {
				pi.appendEntry(STATE_ENTRY, {
					channel: next.channel,
					originalTools: next.originalTools,
				});
			}
			return applied;
		} finally {
			applying = false;
		}
	}

	async function enforceModel(ctx: ExtensionContext): Promise<void> {
		if (ctx.model && modelPermitted(config, activeState.channel, ctx.model.provider, ctx.model.id)) return;
		applying = true;
		try {
			await setChannelModel(ctx, activeState.channel);
		} finally {
			applying = false;
		}
	}

	pi.on("session_start", async (event, ctx) => {
		const initialTools = pi.getActiveTools();
		const entries = ctx.sessionManager.getEntries() as StoredEntry[];
		const restored = restoreState(entries, initialTools);
		const flags = parseFlags(
			{
				personal: Boolean(pi.getFlag("personal")),
				company: Boolean(pi.getFlag("company")),
			},
			initialTools,
		);
		if (configError) notify(ctx, `${configError} Using built-in defaults.`, "warning");
		if (flags.error) notify(ctx, `${flags.error} Using PERSONAL.`, "warning");

		let next: ChannelState;
		let persist = true;
		let keepModel = false;
		const oldConversation = hasConversation(entries);
		if (restored?.channel === "personal") {
			next = restored;
			persist = false;
			if (flags.explicit && flags.state.channel === "company") {
				notify(ctx, "This session is personal. Use /company to upgrade it explicitly.", "warning");
			}
		} else if (restored?.channel === "company") {
			// The session file already records the consent, so resume, reload, fork and
			// non-interactive continuation keep the marker without asking again.
			next = flags.explicit ? flags.state : restored;
			persist = next.channel !== restored.channel;
		} else if (oldConversation) {
			if (flags.explicit && flags.state.channel === "company") {
				next = personalState(initialTools);
				notify(ctx, "Unknown or mixed history cannot be authorized for COMPANY by a flag. Use /company to upgrade explicitly.", "warning");
			} else if (ctx.mode === "tui" && event.reason !== "reload") {
				const choice = await ctx.ui.select("Data channel for this existing session", ["PERSONAL (default)", "COMPANY"]);
				next = choice === "COMPANY" ? companyState(initialTools) : personalState(initialTools);
			} else {
				next = personalState(initialTools);
			}
		} else if (flags.explicit) {
			next = flags.state;
		} else {
			// A new session without flags follows the model already selected (for
			// example a worker launched with `pi --model ...`): a company-matching
			// model makes the session COMPANY, anything else PERSONAL, and the model
			// is kept instead of being replaced by the channel default.
			const current = ctx.model;
			const currentIsCompany = Boolean(current && isCompanyModel(config, current.provider, current.id));
			if (currentIsCompany) {
				next = companyState(initialTools);
				keepModel = true;
			} else if (ctx.mode !== "tui" || event.reason === "reload" || hasStartupModelArg()) {
				next = personalState(initialTools);
				keepModel = Boolean(current);
			} else {
				const choice = await ctx.ui.select("Data channel for this new session", ["PERSONAL (default)", "COMPANY"]);
				next = choice === "COMPANY" ? companyState(initialTools) : personalState(initialTools);
				keepModel = choice !== "COMPANY" && Boolean(current);
			}
		}
		await applyState(ctx, next, persist, keepModel);
		if (isMarkerOnlyName(pi.getSessionName())) pi.setSessionName("");
	});

	pi.on("model_select", async (event, ctx) => {
		if (applying) return;
		const { provider, id } = event.model;
		// A COMPANY session may pick any model; a PERSONAL session may pick anything
		// that is not a company model without asking.
		if (activeState.channel === "company" || !isCompanyModel(config, provider, id)) return;
		// An explicit pick of a company model in a PERSONAL session: confirm, then
		// keep the picked model and record the upgrade.
		if (!ctx.hasUI) {
			notify(
				ctx,
				`This session is PERSONAL; ${provider}/${id} is a company model. Use --company or /company to authorize it.`,
				"warning",
			);
			await enforceModel(ctx);
			return;
		}
		const approved = await ctx.ui.confirm(
			"Send this session to a company model?",
			`${provider}/${id} is a company model. Conversation in this session will be sent to it, and the session becomes COMPANY.`,
		);
		if (!approved) {
			notify(ctx, "Session remains PERSONAL.", "warning");
			await enforceModel(ctx);
			return;
		}
		activeState = companyState(activeState.originalTools);
		render(ctx);
		pi.appendEntry(STATE_ENTRY, { channel: "company", originalTools: activeState.originalTools });
		notify(ctx, `Session upgraded to COMPANY for ${provider}/${id}.`);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!applying) await enforceModel(ctx);
		if (event.systemPromptOptions?.sections) {
			event.systemPromptOptions.sections[CHANNEL_SECTION] = channelPromptText(config, activeState.channel);
		}
	});

	pi.registerCommand("company", {
		description: "Upgrade this session to the company route",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();
			if (activeState.channel === "company") {
				notify(ctx, "This session is already COMPANY.");
				return;
			}
			const entries = ctx.sessionManager.getEntries() as StoredEntry[];
			if (hasConversation(entries)) {
				if (!ctx.hasUI) return;
				const approved = await ctx.ui.confirm(
					"Upgrade session to COMPANY?",
					"All existing conversation in this session will be sent to the company provider.",
				);
				if (!approved) {
					notify(ctx, "Session remains PERSONAL.");
					return;
				}
			}
			const upgraded = await applyState(ctx, companyState(activeState.originalTools), true);
			if (upgraded) notify(ctx, "Session upgraded to COMPANY.");
		},
	});

	pi.registerCommand("private", {
		description: "Downgrade this session to the personal-only route",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();
			if (activeState.channel === "personal") {
				notify(ctx, "This session is already PERSONAL.");
				return;
			}
			await applyState(ctx, personalState(activeState.originalTools), true);
			notify(ctx, "Session downgraded to PERSONAL.");
		},
	});

	pi.registerCommand("ask-company", {
		description: "Ask the company model once with only this question, no history or tools",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!question) {
				notify(ctx, "Usage: /ask-company <question>", "warning");
				return;
			}
			const model = ctx.modelRegistry.find(config.provider, config.companyModel);
			if (!model) {
				notify(ctx, `Model ${config.provider}/${config.companyModel} is unavailable.`, "error");
				return;
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);
			if (ctx.hasUI) ctx.ui.setStatus(ASK_STATUS_KEY, "asking COMPANY...");
			try {
				const response = await ctx.modelRegistry.complete(
					model,
					{
						systemPrompt: "Answer the user's single question directly and concisely. Do not call tools.",
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: question }],
								timestamp: Date.now(),
							},
						],
					},
					{ signal: controller.signal, cacheRetention: "none" },
				);
				if (response.stopReason === "aborted") {
					notify(ctx, "Company question cancelled or timed out.", "warning");
					return;
				}
				if (response.stopReason === "error") {
					notify(ctx, `Company question failed: ${response.errorMessage ?? "unknown error"}`, "error");
					return;
				}
				const answer = response.content
					.filter((part): part is { type: "text"; text: string } => part.type === "text")
					.map((part) => part.text)
					.join("\n")
					.trim();
				if (!answer) {
					notify(ctx, "Company model returned no text.", "warning");
					return;
				}
				if (response.usage) {
					pi.appendUsage({
						kind: "ask-company",
						provider: response.provider,
						model: response.model,
						usage: response.usage,
					});
				}
				pi.sendMessage(
					{
						customType: "ask-company",
						content: `**Question:** ${question}\n\n**Company answer:**\n\n${answer}`,
						display: true,
						details: {
							question,
							provider: response.provider,
							model: response.model,
						},
					},
					{ triggerTurn: false },
				);
			} catch (error) {
				notify(ctx, `Company question failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			} finally {
				clearTimeout(timeout);
				if (ctx.hasUI) ctx.ui.setStatus(ASK_STATUS_KEY, undefined);
			}
		},
	});
}
