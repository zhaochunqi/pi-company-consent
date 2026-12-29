import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_ENTRY = "company-consent-state";
const STATUS_KEY = "company-consent";
const ASK_STATUS_KEY = "company-consent-ask";
const ASK_TIMEOUT_MS = 180_000;

export interface ResearchToolsConfig {
	web: string[];
	local: string[];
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
	/** Tool names allowed in each research mode. */
	research: ResearchToolsConfig;
}

export const DEFAULT_CONFIG: ConsentConfig = {
	provider: "magpie",
	personalModel: "group/personal",
	companyModel: "group/company-first",
	companyMatch: ["group/company-first"],
	research: {
		web: ["mcp__parallel_search__web_search", "mcp__parallel_search__web_fetch"],
		local: ["read", "grep", "find", "ls"],
	},
};

export const WEB_TOOLS = DEFAULT_CONFIG.research.web;
export const LOCAL_READ_TOOLS = DEFAULT_CONFIG.research.local;

export type Channel = "personal" | "company";
export type ResearchMode = "web" | "local";

export interface ChannelState {
	channel: Channel;
	research?: ResearchMode;
	originalTools: string[];
}

export interface ConsentFlags {
	personal?: boolean;
	company?: boolean;
	companyResearch?: string;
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
	const researchInput =
		input.research && typeof input.research === "object" ? (input.research as Record<string, unknown>) : {};
	const web = stringList(researchInput.web) ?? [...DEFAULT_CONFIG.research.web];
	const local = stringList(researchInput.local) ?? [...DEFAULT_CONFIG.research.local];
	return {
		provider,
		personalModel,
		companyModel,
		companyMatch: [...companyMatch],
		research: { web: [...web], local: [...local] },
	};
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

export function personalState(originalTools: string[]): ChannelState {
	return { channel: "personal", originalTools: [...originalTools] };
}

export function companyState(originalTools: string[], research?: ResearchMode): ChannelState {
	return { channel: "company", research, originalTools: [...originalTools] };
}

export function parseFlags(flags: ConsentFlags, originalTools: string[]): ParsedFlags {
	const hasResearch = flags.companyResearch !== undefined;
	const explicit = Boolean(flags.personal || flags.company || hasResearch);
	const personal = personalState(originalTools);
	const requested = Number(Boolean(flags.personal)) + Number(Boolean(flags.company)) + Number(hasResearch);
	if (requested > 1) {
		return { explicit: true, state: personal, error: "Choose only one of --personal, --company, or --company-research." };
	}
	if (hasResearch) {
		if (flags.companyResearch !== "web" && flags.companyResearch !== "local") {
			return { explicit: true, state: personal, error: "--company-research must be web or local." };
		}
		return { explicit: true, state: companyState(originalTools, flags.companyResearch) };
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
		if (data.channel === "company") {
			restored = companyState(
				data.originalTools ?? fallbackTools,
				data.research === "web" || data.research === "local" ? data.research : undefined,
			);
		}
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

export function pathIsWithinCwd(input: unknown, cwd: string, canonicalize: (path: string) => string = realpathSync): boolean {
	if (!input || typeof input !== "object" || "paths" in input) return false;
	const rawPath = (input as { path?: unknown }).path ?? cwd;
	if (typeof rawPath !== "string") return false;
	try {
		const root = canonicalize(cwd);
		const target = canonicalize(resolve(cwd, rawPath));
		const rel = relative(root, target);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	} catch {
		return false;
	}
}

export function researchToolAllowed(
	research: ResearchMode,
	toolName: string,
	input: unknown,
	cwd: string,
	canonicalize: (path: string) => string = realpathSync,
	tools: ResearchToolsConfig = DEFAULT_CONFIG.research,
): boolean {
	if (tools.web.includes(toolName)) return true;
	if (research !== "local" || !tools.local.includes(toolName)) return false;
	return pathIsWithinCwd(input, cwd, canonicalize);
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
	pi.registerFlag("company-research", {
		description: "Company route with restricted research tools: web or local",
		type: "string",
	});

	let activeState = personalState([]);
	let applying = false;

	function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	}

	function render(ctx: ExtensionContext): void {
		if (ctx.hasUI) {
			const company = activeState.channel === "company";
			const suffix = activeState.research ? ` ${activeState.research.toUpperCase()} RESEARCH` : "";
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg(company ? "warning" : "success", `${company ? "COMPANY" : "PERSONAL"}${suffix}`),
			);
		}
	}

	function availableTools(names: readonly string[]): string[] {
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		return names.filter((name) => available.has(name));
	}

	function applyResearchTools(state: ChannelState): boolean {
		if (!state.research) return true;
		const web = config.research.web;
		const local = config.research.local;
		const required = state.research === "local" && local.length ? [...web, local[0]] : [...web];
		const present = availableTools(required);
		if (present.length !== required.length) return false;
		const desired = state.research === "web" ? web : [...web, ...local];
		pi.setActiveTools(availableTools(desired));
		return true;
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

	async function applyState(ctx: ExtensionContext, requested: ChannelState, persist: boolean): Promise<boolean> {
		applying = true;
		try {
			let next = companyState(requested.originalTools, requested.research);
			if (requested.channel === "personal") next = personalState(requested.originalTools);
			let applied = true;
			if (next.channel === "company" && !(await setChannelModel(ctx, "company"))) {
				next = personalState(requested.originalTools);
				applied = false;
				persist = false;
			}
			if (next.channel === "company" && next.research) applyResearchTools(next);
			if (next.channel === "personal") {
				await setChannelModel(ctx, "personal");
				pi.setActiveTools(next.originalTools);
			} else if (!next.research) {
				pi.setActiveTools(next.originalTools);
			}
			activeState = next;
			render(ctx);
			if (persist) {
				pi.appendEntry(STATE_ENTRY, {
					channel: next.channel,
					...(next.research ? { research: next.research } : {}),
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
				companyResearch: pi.getFlag("company-research") as string | undefined,
			},
			initialTools,
		);
		if (configError) notify(ctx, `${configError} Using built-in defaults.`, "warning");
		if (flags.error) notify(ctx, `${flags.error} Using PERSONAL.`, "warning");

		let next: ChannelState;
		let persist = true;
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
			persist = next.channel !== restored.channel || next.research !== restored.research;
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
		} else if (ctx.mode !== "tui" || event.reason === "reload") {
			next = personalState(initialTools);
		} else {
			const choice = await ctx.ui.select("Data channel for this new session", ["PERSONAL (default)", "COMPANY"]);
			next = choice === "COMPANY" ? companyState(initialTools) : personalState(initialTools);
		}
		await applyState(ctx, next, persist);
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

	pi.on("before_agent_start", async (_event, ctx) => {
		if (!applying) await enforceModel(ctx);
		if (activeState.research && !applyResearchTools(activeState)) {
			notify(ctx, "Required research tools are unavailable; using PERSONAL instead.", "warning");
			await applyState(ctx, personalState(activeState.originalTools), true);
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (!activeState.research) return undefined;
		if (researchToolAllowed(activeState.research, event.toolName, event.input, ctx.cwd, realpathSync, config.research)) {
			return undefined;
		}
		return {
			block: true,
			reason: `${event.toolName} is outside ${activeState.research.toUpperCase()} RESEARCH permissions.`,
		};
	});

	pi.on("user_bash", (_event, ctx) => {
		if (!activeState.research) return undefined;
		return {
			result: {
				output: `Shell commands are disabled in ${activeState.research.toUpperCase()} RESEARCH mode.`,
				exitCode: 1,
				cancelled: false,
				truncated: false,
			},
		};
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
