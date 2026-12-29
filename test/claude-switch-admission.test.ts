import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pm-claude-switch-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.PI_NO_LOCAL_LLM = "1";
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { registerApiProvider } = await import("@earendil-works/pi-ai/compat");
const { default: multiAccount } = await import("../index.ts");
const { createDestinationHandoff } = await import("../recovery-handoff.ts");
const { fitsDestination } = await import("../recovery-window.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const api = "anthropic-messages" as const, provider = "anthropic-account-1";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const claude = (id: string) => ({ provider, id, api, name: id, reasoning: false, baseUrl: "http://127.0.0.1:1",
	input: ["text" as const, "image" as const], cost, contextWindow: 1000000, maxTokens: 128000, inputLimits: { maxRequestBytes: 32 * 1024 * 1024 } });
// The owner's early compaction point: summarize near 300k of a 1M window.
const compaction = { enabled: true, reserveTokens: 700000, keepRecentTokens: 20000 };
const png = "iVBORw0KGgoA" + "A".repeat(1_200_000 - 12);
const image = { type: "image" as const, mimeType: "image/png", data: png };
const wireImage = { type: "image", source: { type: "base64", media_type: "image/png", data: png } };
const write = (name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data));

test("a screenshot-heavy session keeps running through a Claude model switch and a large tool loop", { timeout: 20000 }, async () => {
	const models = [claude("claude-opus-5-5"), claude("claude-opus-5-6")];
	write("auth.json", { [provider]: { type: "oauth", access: "synthetic", refresh: "synthetic-refresh", expires: 4102444800000 } });
	write("provider-failover.json", { childProxy: false, autoDiscoverModels: false, showUsage: false, onlyActive: false,
		followLastSuccessfulModel: false, includeOtherProviders: false, fallbacks: [provider], includeCursor: false });
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => { throw new Error("external requests forbidden"); }) as typeof fetch;
	let calls = 0;
	const failures: string[] = [], fenced: boolean[] = [];
	const stream = (model: any, context: any, options: any = {}) => {
		const s = createAssistantMessageEventStream();
		queueMicrotask(async () => {
			const input = 40000 + calls * 1000;
			const message: any = { role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(),
				usage: { input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5, cost }, content: [{ type: "text", text: "DONE" }], stopReason: "stop" };
			try {
				const messages = context.messages.filter((m: any) => m.role !== "system").map((m: any) => {
					const content = Array.isArray(m.content) ? m.content.map((c: any) => c.type === "image" ? wireImage : c) : m.content;
					return m.role === "toolResult" ? { role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content }] } : { role: m.role, content };
				});
				await options.onPayload?.({ model: model.id, messages, max_tokens: options.maxTokens ?? model.maxTokens }, model);
				fenced.push(options.disableContinuation === true);
				if (++calls <= 3) {
					message.stopReason = "toolUse";
					message.content = [{ type: "toolCall", id: `call-${calls}`, name: "look", arguments: {} }];
				}
			} catch (e) {
				failures.push(String(e)); message.stopReason = "error"; message.errorMessage = String(e); message.content = [];
			}
			s.push(message.stopReason === "error" ? { type: "error", reason: "error", error: message } : { type: "done", reason: message.stopReason, message });
			s.end(message);
		});
		return s;
	};
	registerApiProvider({ api, stream, streamSimple: stream } as any);
	const settingsManager = SettingsManager.inMemory({ packages: [], compaction, retry: { enabled: false } } as any);
	const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
		noContextFiles: true, noPromptTemplates: true, systemPrompt: "Fixture.",
		extensionFactories: [async pi => { await multiAccount(pi); }, (pi: any) => {
			pi.registerTool({ name: "look", label: "look", description: "look", parameters: { type: "object", properties: {} },
				// About 115k estimated tokens each: together past the 300k threshold.
				execute: async () => ({ content: [{ type: "text", text: "word ".repeat(75000) }], details: {} }) });
			pi.on("session_start", (_e: any, ctx: any) => {
				const cfg = ctx.modelRegistry.getRegisteredProviderConfig(provider);
				ctx.modelRegistry.registerProvider(provider, { ...cfg, apiKey: "owned-no-network", models });
			});
		}] });
	await loader.reload();
	// 14 screenshots: past the general 16 MiB cap, within Claude's 32 MiB.
	const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
	sessionManager.appendMessage({ role: "user", content: Array(14).fill(image), timestamp: 1 });
	const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, settingsManager,
		sessionManager, model: models[0] as any } as any);
	try {
		await session.bindExtensions({});
		// T3 Code starts the default model, then selects the requested one.
		await session.setModel(models[1] as any);
		await session.prompt("Look at the screenshots.");
		assert.deepEqual(failures, []);
		assert.equal(calls, 4);
		// Only the first request after the selection is a destination handoff.
		assert.deepEqual(fenced, [true, false, false, false]);
	} finally { session.dispose(); globalThis.fetch = realFetch; }
});

const request = (content: unknown[], extra = {}) => ({ model: "claude-opus-5-6", max_tokens: 32000, messages: [{ role: "user", content }], ...extra });
const small = { ...claude("claude-opus-5-6"), contextWindow: 200000, maxTokens: 32000 };

test("Claude images count as vision tokens on the wire, directly and inside tool results", () => {
	const nested = { type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "shot" }, wireImage] };
	for (const content of [[wireImage], [nested], [nested, wireImage]]) {
		const body = request(content), bytes = Buffer.byteLength(JSON.stringify(body));
		assert.ok(fitsDestination(body, small));
		assert.ok(!fitsDestination(body, { ...small, inputLimits: { maxRequestBytes: bytes - 1 } }), "transport bytes stay exact");
		assert.ok(!fitsDestination(body, { ...small, input: ["text"] }));
	}
});

test("image-shaped text and unsupported Claude image data still consume the text budget", () => {
	for (const part of [{ type: "text", text: JSON.stringify(wireImage) },
		{ ...wireImage, source: { ...wireImage.source, media_type: "text/plain" } },
		{ ...wireImage, source: { ...wireImage.source, data: png + "!!!!" } },
		{ type: "tool_result", tool_use_id: "t", content: JSON.stringify(wireImage) }])
		assert.ok(!fitsDestination(request([part]), small));
	assert.ok(!fitsDestination(request([wireImage], { system: "x".repeat(700000) }), small));
});

test("an early compaction threshold does not veto a Claude request; the real window still does", () => {
	const sessionManager = SessionManager.inMemory("/tmp/pi-claude-reserve"), model = claude("claude-opus-5-6");
	const ctx = { model, sessionManager, getSystemPrompt: () => "Fixture." };
	const handoff = createDestinationHandoff({ getSettings: () => ({ compaction }) } as any, () => true, () => 0);
	const project = (chars: number) => {
		const messages = [{ role: "user", content: "x".repeat(chars), timestamp: 1 }];
		handoff.begin(ctx, model);
		const view = handoff.project(messages, ctx), admit = handoff.bind(model, { sessionId: sessionManager.getSessionId() })!;
		return { view, send: () => admit(request([{ type: "text", text: messages[0].content }]), model) };
	};
	const early = project(1_300_000); // About 400k estimated tokens: past the 300k threshold, well inside 1M.
	assert.ok(early.view);
	early.send();
	const full = project(3_400_000);
	assert.equal(full.view, undefined);
	assert.throws(full.send, /no admissible projection/);
	// Pi still compacts at the owner's threshold instead of deferring to this wider limit.
	sessionManager.appendMessage({ role: "user", content: "x".repeat(1_300_000), timestamp: 1 });
	handoff.begin(ctx, model);
	assert.equal(handoff.canDeferThreshold(ctx), false);
	assert.equal(handoff.requiresCut(ctx, model), false);
});
