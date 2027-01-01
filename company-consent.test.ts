import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import companyConsent, {
	DEFAULT_CONFIG,
	configPath,
	globMatches,
	hasConversation,
	hasStartupModelArg,
	isCompanyModel,
	loadConfig,
	modelPermitted,
	normalizeConfig,
	parseFlags,
	isMarkerOnlyName,
	restoreState,
} from "./index.ts";

const DEFAULT_TOOLS = ["read", "bash", "codemode"];

function stateEntry(channel: string) {
	return {
		type: "custom",
		customType: "company-consent-state",
		data: { channel, originalTools: DEFAULT_TOOLS },
	};
}

const DEFAULT_RESPONSE = {
	stopReason: "stop",
	content: [{ type: "text", text: "A clear answer." }],
	provider: "magpie",
	model: "api-local/local-deepseek-flash",
	usage: { input: 12, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 17 },
};

function harness({
	flags = {},
	entries = [],
	mode = "print",
	reason = "startup",
	choice,
	confirmed = false,
	response = DEFAULT_RESPONSE,
	name = "",
	missingModels = [],
	config,
	model = { provider: "magpie", id: "group/personal" },
	argv,
}: {
	flags?: Record<string, unknown>;
	entries?: unknown[];
	mode?: string;
	reason?: string;
	choice?: string;
	confirmed?: boolean;
	response?: unknown;
	name?: string;
	missingModels?: string[];
	config?: Record<string, unknown>;
	model?: { provider: string; id: string };
	argv?: string[];
} = {}) {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, Function>();
	const appended: unknown[] = [];
	const selected: string[] = [];
	const selectCalls: string[] = [];
	const confirmCalls: string[] = [];
	const statuses: string[] = [];
	const notifications: string[] = [];
	const completeCalls: Array<{ model: unknown; context: unknown; options: unknown }> = [];
	const sentMessages: Array<{ message: unknown; options: unknown }> = [];
	const usageEntries: unknown[] = [];
	let activeTools = [...DEFAULT_TOOLS];
	let availableTools = [...DEFAULT_TOOLS];
	let currentModel = model;
	let sessionName = name;
	const pi = {
		registerFlag() {},
		getFlag(name: string) { return flags[name]; },
		on(name: string, handler: Function) { handlers.set(name, handler); },
		registerCommand(name: string, options: { handler: Function }) { commands.set(name, options.handler); },
		appendEntry(customType: string, data: unknown) { appended.push({ customType, data }); },
		appendUsage(record: unknown) { usageEntries.push(record); },
		sendMessage(message: unknown, options: unknown) { sentMessages.push({ message, options }); },
		getActiveTools() { return [...activeTools]; },
		getAllTools() { return availableTools.map((name) => ({ name })); },
		setActiveTools(names: string[]) { activeTools = [...names]; },
		async setModel(model: { provider: string; id: string }) {
			currentModel = model;
			selected.push(`${model.provider}/${model.id}`);
			return true;
		},
		setSessionName(name: string) { sessionName = name; },
		getSessionName() { return sessionName; },
	};
	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		cwd: "/tmp",
		get model() { return currentModel; },
		modelRegistry: {
			find(provider: string, id: string) {
				if (missingModels.includes(id)) return undefined;
				return { provider, id };
			},
			async complete(model: unknown, context: unknown, options: unknown) {
				completeCalls.push({ model, context, options });
				return response;
			},
		},
		sessionManager: { getEntries: () => entries },
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			notify(message: string) { notifications.push(message); },
			setStatus(_key: string, text?: string) { if (text) statuses.push(text); },
			async select(title: string) { selectCalls.push(title); return choice; },
			async confirm(title: string) { confirmCalls.push(title); return confirmed; },
		},
		async waitForIdle() {},
	};
	companyConsent(pi as never, config === undefined ? {} : { config: normalizeConfig(config) });
	return {
		handlers,
		commands,
		appended,
		selected,
		selectCalls,
		confirmCalls,
		statuses,
		notifications,
		completeCalls,
		sentMessages,
		usageEntries,
		ctx,
		get activeTools() { return [...activeTools]; },
		get sessionName() { return sessionName; },
		setCurrentModel(model: { provider: string; id: string }) { currentModel = model; },
		async beforeAgentStart() {
			const event = {
				type: "before_agent_start",
				messageType: "user",
				systemPromptOptions: {
					sections: {} as Record<string, string>,
					forceSystemPrompt: undefined as string | undefined,
				},
			};
			await handlers.get("before_agent_start")?.(event, ctx);
			return event;
		},
		async start() {
			const originalArgv = process.argv;
			if (argv) process.argv = argv;
			try {
				await handlers.get("session_start")?.({ reason }, ctx);
			} finally {
				process.argv = originalArgv;
			}
		},
	};
}

test("personal and company flags conflict and fail personal", () => {
	const conflict = parseFlags({ personal: true, company: true }, DEFAULT_TOOLS);
	assert.equal(conflict.state.channel, "personal");
	assert.match(conflict.error ?? "", /only one/);
	const company = parseFlags({ company: true }, DEFAULT_TOOLS);
	assert.equal(company.state.channel, "company");
	assert.equal(company.explicit, true);
});

test("the latest marker wins so an upgrade can override an earlier personal marker", () => {
	const restored = restoreState([stateEntry("company"), stateEntry("personal"), stateEntry("company")], DEFAULT_TOOLS);
	assert.equal(restored?.channel, "company");
	const downgraded = restoreState([stateEntry("personal"), stateEntry("company"), stateEntry("personal")], DEFAULT_TOOLS);
	assert.equal(downgraded?.channel, "personal");
});

test("unknown and mixed history is detectable", () => {
	assert.equal(hasConversation([{ type: "model_change" }]), false);
	assert.equal(hasConversation([{ type: "message" }]), true);
	assert.equal(hasConversation([{ type: "custom_message" }]), true);
});

test("only marker-only names are treated as leftover channel names", () => {
	assert.equal(isMarkerOnlyName("[PERSONAL]"), true);
	assert.equal(isMarkerOnlyName("[COMPANY]"), true);
	assert.equal(isMarkerOnlyName("[PERSONAL] Research"), false);
	assert.equal(isMarkerOnlyName("Research"), false);
	assert.equal(isMarkerOnlyName(""), false);
});

test("non-interactive startup defaults to personal and keeps the session model", async () => {
	const h = harness();
	await h.start();
	assert.equal(h.ctx.model.id, "group/personal");
	assert.equal(h.selected.length, 0);
	assert.deepEqual(h.activeTools, DEFAULT_TOOLS);
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "personal");
});

test("a new session started on a company model becomes COMPANY and keeps that model", async () => {
	const h = harness({
		model: { provider: "magpie", id: "api-local/local-qwen4-35b-a3b" },
		config: { companyMatch: ["api-local/*", "group/company-first"] },
	});
	await h.start();
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
	assert.equal(h.selected.length, 0);
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "company");
	await h.beforeAgentStart();
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
});

test("a new session started on a personal model keeps that model", async () => {
	const h = harness({ model: { provider: "magpie", id: "group/daily" } });
	await h.start();
	assert.equal(h.ctx.model.id, "group/daily");
	assert.equal(h.selected.length, 0);
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "personal");
});

test("an interactive new session started on a company model does not ask again", async () => {
	const h = harness({ mode: "tui", model: { provider: "magpie", id: "group/company-first" } });
	await h.start();
	assert.deepEqual(h.selectCalls, []);
	assert.equal(h.ctx.model.id, "group/company-first");
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "company");
});

test("an interactive new session started on a personal model with --model keeps it without asking", async () => {
	const h = harness({
		mode: "tui",
		model: { provider: "magpie", id: "group/daily" },
		argv: ["node", "pi", "--model", "group/daily"],
	});
	await h.start();
	assert.deepEqual(h.selectCalls, []);
	assert.equal(h.ctx.model.id, "group/daily");
	assert.equal(h.selected.length, 0);
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "personal");
});

test("an interactive new session started on a personal model without --model still asks once", async () => {
	const h = harness({
		mode: "tui",
		model: { provider: "magpie", id: "group/daily" },
		argv: ["node", "pi"],
	});
	await h.start();
	assert.equal(h.selectCalls.length, 1);
});

test("a -- terminator does not suppress the interactive consent prompt", async () => {
	const h = harness({
		mode: "tui",
		model: { provider: "magpie", id: "group/daily" },
		argv: ["node", "pi", "--", "--model", "group/daily"],
	});
	await h.start();
	assert.equal(h.selectCalls.length, 1);
});

test("hasStartupModelArg only recognizes an explicit --model token before --", () => {
	assert.equal(hasStartupModelArg(["node", "pi", "--model", "group/daily"]), true);
	assert.equal(hasStartupModelArg(["node", "pi", "--model=group/daily"]), false);
	assert.equal(hasStartupModelArg(["node", "pi"]), false);
	assert.equal(hasStartupModelArg(["node", "pi", "--", "--model", "group/daily"]), false);
});

test("an interactive company selection uses the company group without renaming the session", async () => {
	const h = harness({ mode: "tui", choice: "COMPANY", name: "Research" });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/company-first");
	assert.equal(h.sessionName, "Research");
});

test("leftover marker-only session names are cleared on start", async () => {
	const h = harness({ name: "[PERSONAL]" });
	await h.start();
	assert.equal(h.sessionName, "");
	const kept = harness({ name: "[PERSONAL] Research" });
	await kept.start();
	assert.equal(kept.sessionName, "[PERSONAL] Research");
});

test("company flags cannot authorize unknown or personal history", async () => {
	for (const entries of [[{ type: "message" }], [stateEntry("personal")]]) {
		const h = harness({ flags: { company: true }, entries });
		await h.start();
		assert.equal(h.selected.at(-1), "magpie/group/personal");
	}
});

test("company history keeps its marker on resume in every mode without asking again", async () => {
	for (const [mode, reason] of [
		["print", "resume"],
		["tui", "resume"],
		["tui", "fork"],
		["tui", "startup"],
		["print", "startup"],
	] as const) {
		const h = harness({ mode, reason, entries: [stateEntry("company")] });
		await h.start();
		assert.equal(h.selected.at(-1), "magpie/group/company-first", `${mode}/${reason}`);
		assert.equal(h.appended.length, 0, `${mode}/${reason}`);
		assert.deepEqual(h.confirmCalls, [], `${mode}/${reason}`);
		assert.deepEqual(h.selectCalls, [], `${mode}/${reason}`);
	}
});

test("an explicit personal flag overrides a company marker on resume", async () => {
	const h = harness({ entries: [stateEntry("company")], flags: { personal: true }, reason: "resume" });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.equal((h.appended.at(-1) as { data: { channel: string } }).data.channel, "personal");
});

test("company history survives reload without another prompt", async () => {
	const h = harness({ entries: [stateEntry("company")], reason: "reload" });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/company-first");
	assert.equal(h.appended.length, 0);
});

test("explicit company authorization resumes company history", async () => {
	const h = harness({ entries: [stateEntry("company")], flags: { company: true }, reason: "resume" });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/company-first");
});

test("private downgrades and restores original tools", async () => {
	const h = harness({ flags: { company: true } });
	await h.start();
	await h.commands.get("private")?.("", h.ctx);
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.deepEqual(h.activeTools, DEFAULT_TOOLS);
	assert.equal((h.appended.at(-1) as { data: { channel: string } }).data.channel, "personal");
});

test("existing history without a marker asks in interactive mode instead of forcing personal", async () => {
	const company = harness({ mode: "tui", choice: "COMPANY", entries: [{ type: "message" }] });
	await company.start();
	assert.equal(company.selected.at(-1), "magpie/group/company-first");
	assert.equal((company.appended.at(-1) as { data: { channel: string } }).data.channel, "company");
	const personal = harness({ mode: "tui", entries: [{ type: "message" }] });
	await personal.start();
	assert.equal(personal.selected.at(-1), "magpie/group/personal");
});

test("an unavailable company model does not persist a personal marker", async () => {
	const h = harness({ mode: "tui", choice: "COMPANY", missingModels: ["group/company-first"] });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.equal(h.appended.length, 0);
});

test("/company upgrades an empty personal session without confirmation", async () => {
	const h = harness();
	await h.start();
	await h.commands.get("company")?.("", h.ctx);
	assert.equal(h.selected.at(-1), "magpie/group/company-first");
	assert.equal((h.appended.at(-1) as { data: { channel: string } }).data.channel, "company");
});

test("/company requires confirmation when the session already has conversation", async () => {
	const declined = harness({ mode: "tui", entries: [{ type: "message" }, stateEntry("personal")] });
	await declined.start();
	await declined.commands.get("company")?.("", declined.ctx);
	assert.equal(declined.selected.at(-1), "magpie/group/personal");
	assert.equal(declined.appended.length, 0);

	const approved = harness({ mode: "tui", entries: [{ type: "message" }, stateEntry("personal")], confirmed: true });
	await approved.start();
	await approved.commands.get("company")?.("", approved.ctx);
	assert.equal(approved.selected.at(-1), "magpie/group/company-first");
	assert.equal((approved.appended.at(-1) as { data: { channel: string } }).data.channel, "company");
});

test("personal sessions ask before switching to a company model and revert when declined", async () => {
	const h = harness({ mode: "tui" });
	await h.start();
	const company = { provider: "magpie", id: "group/company-first" };
	h.setCurrentModel(company);
	await h.handlers.get("model_select")?.({ model: company }, h.ctx);
	assert.equal(h.confirmCalls.length, 1);
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.equal(h.ctx.model.id, "group/personal");
	assert.match(h.notifications.at(-1) ?? "", /remains PERSONAL/);
});

test("an approved company-model pick keeps the picked model and upgrades the marker", async () => {
	const h = harness({
		mode: "tui",
		confirmed: true,
		config: { companyMatch: ["group/company-first", "group/company", "api-local/*"] },
	});
	await h.start();
	const qwen = { provider: "magpie", id: "api-local/local-qwen4-35b-a3b" };
	h.setCurrentModel(qwen);
	await h.handlers.get("model_select")?.({ model: qwen }, h.ctx);
	assert.equal(h.confirmCalls.length, 1);
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
	assert.equal(h.selected.length, 0);
	assert.equal((h.appended.at(-1) as { data: { channel: string } }).data.channel, "company");
	assert.match(h.statuses.at(-1) ?? "", /COMPANY/);
	await h.beforeAgentStart();
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
});

test("personal sessions may switch to any personal model without confirmation", async () => {
	const h = harness({ mode: "tui" });
	await h.start();
	const daily = { provider: "magpie", id: "group/daily" };
	h.setCurrentModel(daily);
	await h.handlers.get("model_select")?.({ model: daily }, h.ctx);
	assert.equal(h.confirmCalls.length, 0);
	assert.equal(h.ctx.model.id, "group/daily");
	assert.equal(h.appended.length, 1);
	assert.equal((h.appended[0] as { data: { channel: string } }).data.channel, "personal");
});

test("non-interactive personal sessions revert company-model picks without leaking", async () => {
	const h = harness({ mode: "print" });
	await h.start();
	const company = { provider: "magpie", id: "group/company-first" };
	h.setCurrentModel(company);
	await h.handlers.get("model_select")?.({ model: company }, h.ctx);
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.equal(h.appended.length, 1);
	assert.equal((h.appended.at(-1) as { data: { channel: string } }).data.channel, "personal");
});

test("a personal channel refuses to run a company model at agent start", async () => {
	const h = harness();
	await h.start();
	h.setCurrentModel({ provider: "magpie", id: "group/company-first" });
	await h.beforeAgentStart();
	assert.equal(h.selected.at(-1), "magpie/group/personal");
});

test("company sessions may pick any model without changing the channel", async () => {
	const h = harness({
		mode: "tui",
		flags: { company: true },
		config: { companyMatch: ["group/company-first", "api-local/*"] },
	});
	await h.start();
	const appendedAfterStart = h.appended.length;
	const qwen = { provider: "magpie", id: "api-local/local-qwen4-35b-a3b" };
	h.setCurrentModel(qwen);
	await h.handlers.get("model_select")?.({ model: qwen }, h.ctx);
	assert.equal(h.confirmCalls.length, 0);
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
	assert.equal(h.appended.length, appendedAfterStart);
	await h.beforeAgentStart();
	assert.equal(h.ctx.model.id, "api-local/local-qwen4-35b-a3b");
});

test("company sessions may temporarily use the personal route", async () => {
	const h = harness({ flags: { company: true } });
	await h.start();
	assert.equal(h.selected.at(-1), "magpie/group/company-first");
	const personal = { provider: "magpie", id: "group/personal" };
	h.setCurrentModel(personal);
	await h.handlers.get("model_select")?.({ model: personal }, h.ctx);
	const selectedBefore = h.selected.length;
	await h.beforeAgentStart();
	assert.equal(h.ctx.model.id, "group/personal");
	assert.equal(h.selected.length, selectedBefore);
	assert.equal(h.notifications.length, 0);
	const company = { provider: "magpie", id: "group/company-first" };
	h.setCurrentModel(company);
	await h.handlers.get("model_select")?.({ model: company }, h.ctx);
	assert.equal(h.ctx.model.id, "group/company-first");
});

test("ask-company sends only the question without history or tools", async () => {
	const h = harness({
		entries: [stateEntry("personal"), { type: "message", private: "do not send" }],
	});
	await h.start();
	await h.commands.get("ask-company")?.("Explain Rust lifetimes", h.ctx);
	assert.equal(h.completeCalls.length, 1);
	const call = h.completeCalls[0];
	assert.deepEqual(call.model, { provider: "magpie", id: "group/company-first" });
	const context = call.context as { systemPrompt: string; messages: Array<{ content: Array<{ text: string }> }> };
	assert.equal(context.messages.length, 1);
	assert.equal(context.messages[0].content[0].text, "Explain Rust lifetimes");
	assert.equal("tools" in context, false);
	assert.equal(JSON.stringify(context).includes("do not send"), false);
	assert.equal((call.options as { cacheRetention: string }).cacheRetention, "none");
	assert.equal(h.selected.at(-1), "magpie/group/personal");
	assert.equal(h.sentMessages.length, 1);
	const sent = h.sentMessages[0];
	assert.equal((sent.message as { customType: string }).customType, "ask-company");
	assert.match((sent.message as { content: string }).content, /A clear answer/);
	assert.deepEqual(sent.options, { triggerTurn: false });
	assert.equal((h.usageEntries[0] as { kind: string }).kind, "ask-company");
});

test("ask-company requires a question and reports provider errors", async () => {
	const h = harness();
	await h.start();
	await h.commands.get("ask-company")?.("   ", h.ctx);
	assert.equal(h.completeCalls.length, 0);
	const failed = harness({
		mode: "rpc",
		response: { stopReason: "error", errorMessage: "quota exhausted", content: [] },
	});
	await failed.start();
	await failed.commands.get("ask-company")?.("Explain something", failed.ctx);
	assert.equal(failed.sentMessages.length, 0);
	assert.match(failed.notifications.at(-1) ?? "", /quota exhausted/);
});

test("config defaults and overrides normalize safely", () => {
	const defaults = normalizeConfig(undefined);
	assert.equal(defaults.provider, "magpie");
	assert.equal(defaults.personalModel, "group/personal");
	assert.equal(defaults.companyModel, "group/company-first");
	assert.deepEqual(defaults.companyMatch, ["group/company-first"]);
	assert.equal(defaults.channelPrompt, undefined);
	const custom = normalizeConfig({
		provider: "other",
		personalModel: "group/private",
		companyModel: "group/work",
		companyMatch: ["api-local/*", "group/work"],
	});
	assert.equal(custom.provider, "other");
	assert.equal(custom.personalModel, "group/private");
	assert.equal(custom.companyModel, "group/work");
	assert.deepEqual(custom.companyMatch, ["api-local/*", "group/work"]);
	const malformed = normalizeConfig({ companyMatch: "not-a-list" });
	assert.deepEqual(malformed.companyMatch, ["group/company-first"]);
});

test("company model classification follows the configured glob patterns", () => {
	const config = normalizeConfig({ companyMatch: ["group/company-first", "group/company", "api-local/*"] });
	assert.equal(globMatches("api-local/*", "api-local/local-qwen4-35b-a3b"), true);
	assert.equal(globMatches("api-local/*", "api-localx/qwen"), false);
	assert.equal(isCompanyModel(config, "magpie", "api-local/local-qwen4-35b-a3b"), true);
	assert.equal(isCompanyModel(config, "magpie", "group/company"), true);
	assert.equal(isCompanyModel(config, "magpie", "group/personal"), false);
	assert.equal(isCompanyModel(config, "anthropic", "api-local/local-qwen4-35b-a3b"), false);
	assert.equal(modelPermitted(config, "personal", "magpie", "api-local/local-qwen4-35b-a3b"), false);
	assert.equal(modelPermitted(config, "company", "magpie", "api-local/local-qwen4-35b-a3b"), true);
	assert.equal(modelPermitted(config, "company", "magpie", "group/personal"), true);
});

test("config path and file loading fall back to defaults", () => {
	assert.equal(configPath({ PI_COMPANY_CONSENT_CONFIG: "/tmp/custom.json" }), "/tmp/custom.json");
	assert.match(configPath({ PI_CODING_AGENT_DIR: "/tmp/agent" }), /\/tmp\/agent\/company-consent\.json$/);
	const dir = mkdtempSync(join(tmpdir(), "company-consent-config-"));
	try {
		const missing = loadConfig(join(dir, "missing.json"));
		assert.equal(missing.error, undefined);
		assert.equal(missing.config.companyModel, "group/company-first");
		const path = join(dir, "company-consent.json");
		writeFileSync(path, JSON.stringify({ companyMatch: ["api-local/*"] }));
		const loaded = loadConfig(path);
		assert.equal(loaded.error, undefined);
		assert.deepEqual(loaded.config.companyMatch, ["api-local/*"]);
		writeFileSync(path, "{not json");
		const broken = loadConfig(path);
		assert.match(broken.error ?? "", /Invalid JSON/);
		assert.equal(broken.config.personalModel, "group/personal");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("custom personal and company models are used for channel defaults", async () => {
	const h = harness({
		config: { personalModel: "group/private", companyModel: "group/work" },
		model: { provider: "magpie", id: "group/private" },
	});
	await h.start();
	assert.equal(h.ctx.model.id, "group/private");
	await h.commands.get("company")?.("", h.ctx);
	assert.equal(h.selected.at(-1), "magpie/group/work");
});

test("before_agent_start injects the PERSONAL channel fact without replacing the system prompt", async () => {
	const h = harness();
	await h.start();
	const event = await h.beforeAgentStart();
	assert.deepEqual(event.systemPromptOptions.sections, { "session-channel": "Session channel: PERSONAL" });
	assert.equal(event.systemPromptOptions.forceSystemPrompt, undefined);
});

test("before_agent_start injects COMPANY after /company and an approved model-select upgrade", async () => {
	const h = harness({ flags: { company: true } });
	await h.start();
	assert.equal((await h.beforeAgentStart()).systemPromptOptions.sections["session-channel"], "Session channel: COMPANY");

	const upgraded = harness({ mode: "tui", confirmed: true });
	await upgraded.start();
	assert.equal(
		(await upgraded.beforeAgentStart()).systemPromptOptions.sections["session-channel"],
		"Session channel: PERSONAL",
	);
	const company = { provider: "magpie", id: "group/company-first" };
	upgraded.setCurrentModel(company);
	await upgraded.handlers.get("model_select")?.({ model: company }, upgraded.ctx);
	assert.equal(
		(await upgraded.beforeAgentStart()).systemPromptOptions.sections["session-channel"],
		"Session channel: COMPANY",
	);
});

test("/private after /company flips the injected channel fact on the next run", async () => {
	const h = harness();
	await h.start();
	await h.commands.get("company")?.("", h.ctx);
	assert.equal((await h.beforeAgentStart()).systemPromptOptions.sections["session-channel"], "Session channel: COMPANY");
	await h.commands.get("private")?.("", h.ctx);
	assert.equal((await h.beforeAgentStart()).systemPromptOptions.sections["session-channel"], "Session channel: PERSONAL");
});

test("channelPrompt config overrides are honored and wrong-typed values fall back", async () => {
	const custom = harness({
		config: { channelPrompt: { personal: "Personal routing active", company: "Company routing active" } },
	});
	await custom.start();
	assert.equal(
		(await custom.beforeAgentStart()).systemPromptOptions.sections["session-channel"],
		"Personal routing active",
	);
	await custom.commands.get("company")?.("", custom.ctx);
	assert.equal(
		(await custom.beforeAgentStart()).systemPromptOptions.sections["session-channel"],
		"Company routing active",
	);

	const malformed = normalizeConfig({ channelPrompt: { personal: 42, company: "   " } });
	assert.equal(malformed.channelPrompt, undefined);
	const fallback = harness({ config: { channelPrompt: { personal: 42, company: [] } }, flags: { company: true } });
	await fallback.start();
	assert.equal(
		(await fallback.beforeAgentStart()).systemPromptOptions.sections["session-channel"],
		"Session channel: COMPANY",
	);
});

test("default channel prompt and config carry no personal identifiers", async () => {
	assert.equal(DEFAULT_CONFIG.channelPrompt, undefined);
	const h = harness();
	await h.start();
	const text = (await h.beforeAgentStart()).systemPromptOptions.sections["session-channel"];
	assert.equal(text, "Session channel: PERSONAL");
	for (const identifier of ["nas-media", "home-repo", "zhaochunqi", "zhaochunqi-hj"]) {
		assert.equal(JSON.stringify(DEFAULT_CONFIG).includes(identifier), false);
		assert.equal(text.includes(identifier), false);
	}
});
