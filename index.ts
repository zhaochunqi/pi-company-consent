import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_ENTRY = "company-consent-state";
const STATUS_KEY = "company-consent";
const ASK_STATUS_KEY = "company-consent-ask";
const MAGPIE_PROVIDER = "magpie";
const PERSONAL_MODEL_ID = "group/personal";
const COMPANY_MODEL_ID = "group/pi-company";
const ASK_TIMEOUT_MS = 180_000;

export const WEB_TOOLS = [
	"mcp__parallel_search__web_search",
	"mcp__parallel_search__web_fetch",
] as const;
export const LOCAL_READ_TOOLS = ["read", "grep", "find", "ls"] as const;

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
	canonicalize?: (path: string) => string,
): boolean {
	if ((WEB_TOOLS as readonly string[]).includes(toolName)) return true;
	if (research !== "local" || !(LOCAL_READ_TOOLS as readonly string[]).includes(toolName)) return false;
	return pathIsWithinCwd(input, cwd, canonicalize);
}

function modelIdFor(channel: Channel): string {
	return channel === "company" ? COMPANY_MODEL_ID : PERSONAL_MODEL_ID;
}

/** A company session may fall back to the personal route; a personal session never selects the company route. */
export function modelAllowedFor(channel: Channel, provider: string, id: string): boolean {
	if (provider !== MAGPIE_PROVIDER) return false;
	if (id === PERSONAL_MODEL_ID) return true;
	return channel === "company" && id === COMPANY_MODEL_ID;
}

export default function companyConsent(pi: ExtensionAPI): void {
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
		const required = [...WEB_TOOLS, ...(state.research === "local" ? ["read"] : [])];
		const present = availableTools(required);
		if (present.length !== required.length) return false;
		const desired = state.research === "web" ? WEB_TOOLS : [...WEB_TOOLS, ...LOCAL_READ_TOOLS];
		pi.setActiveTools(availableTools(desired));
		return true;
	}

	async function setChannelModel(ctx: ExtensionContext, channel: Channel): Promise<boolean> {
		const id = modelIdFor(channel);
		const model = ctx.modelRegistry.find(MAGPIE_PROVIDER, id);
		if (!model) {
			notify(ctx, `Model ${MAGPIE_PROVIDER}/${id} is unavailable.`, "error");
			return false;
		}
		const ok = await pi.setModel(model);
		if (!ok) notify(ctx, `Could not select ${MAGPIE_PROVIDER}/${id}.`, "error");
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
		if (ctx.model && modelAllowedFor(activeState.channel, ctx.model.provider, ctx.model.id)) return;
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
			if (flags.explicit) {
				next = flags.state;
			} else if (event.reason === "reload") {
				next = restored;
				persist = false;
			} else if (ctx.mode !== "tui") {
				next = personalState(restored.originalTools);
			} else {
				const approved = await ctx.ui.confirm(
					"Resume COMPANY session?",
					"Previous conversation and future tool output may be sent to the company provider.",
				);
				next = approved ? restored : personalState(restored.originalTools);
			}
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
		if (modelAllowedFor(activeState.channel, event.model.provider, event.model.id)) return;
		notify(
			ctx,
			`This session is locked to ${modelIdFor(activeState.channel)}.` +
				(activeState.channel === "company" ? " A COMPANY session only accepts group/pi-company or group/personal." : " Use /company to upgrade."),
			"warning",
		);
		await enforceModel(ctx);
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
		if (researchToolAllowed(activeState.research, event.toolName, event.input, ctx.cwd)) return undefined;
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
			const model = ctx.modelRegistry.find(MAGPIE_PROVIDER, COMPANY_MODEL_ID);
			if (!model) {
				notify(ctx, `Model ${MAGPIE_PROVIDER}/${COMPANY_MODEL_ID} is unavailable.`, "error");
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
