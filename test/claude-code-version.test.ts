import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const read = (relative: string) =>
	readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const indexSource = read("../index.ts");
const EXTRACT = /CLAUDE_CODE_VERSION = "([^"]+)"/g;

test("CLAUDE_CODE_VERSION is a single x.y.z constant feeding the billing header", () => {
	const matches = [...indexSource.matchAll(EXTRACT)];
	assert.equal(
		matches.length,
		1,
		`expected exactly one CLAUDE_CODE_VERSION assignment in index.ts, found ${matches.length}`,
	);
	assert.match(
		matches[0]![1]!,
		/^\d+\.\d+\.\d+$/,
		"CLAUDE_CODE_VERSION must be a plain x.y.z release string",
	);
	assert.ok(
		indexSource.includes("newerClaudeCodeVersion(CLAUDE_CODE_VERSION, detected)") &&
			indexSource.includes("cc_version=${version}"),
		"CLAUDE_CODE_VERSION is no longer the floor of the billing header version",
	);
});

test("a newer locally installed Claude Code wins over the constant, never an older one", async () => {
	const { newerClaudeCodeVersion, parseClaudeCodeVersionOutput } = await import("../index.ts");
	assert.equal(parseClaudeCodeVersionOutput("2.1.290 (Claude Code)\n"), "2.1.290");
	assert.equal(parseClaudeCodeVersionOutput("command not found"), undefined);
	assert.equal(newerClaudeCodeVersion("2.1.281", "2.1.290"), "2.1.290");
	assert.equal(newerClaudeCodeVersion("2.1.281", "2.1.99"), "2.1.281");
	assert.equal(newerClaudeCodeVersion("2.1.281", "2.2.0"), "2.2.0");
	assert.equal(newerClaudeCodeVersion("2.1.281", undefined), "2.1.281");
	assert.equal(newerClaudeCodeVersion("2.1.281", "garbage"), "2.1.281");
});

// Anthropic gates new models on the claude-cli user-agent version (Fable 5.2 needs 2.1.290 while
// Pi core pins 2.1.280), so the billing-header version alone is not enough.
test("Anthropic OAuth requests advertise the billing-header Claude Code version in user-agent", async () => {
	const { withClaudeCodeUserAgent } = await import("../index.ts");
	const apiKeyOptions = { apiKey: "sk-ant-api03-x", headers: { a: "1" } };
	assert.equal(withClaudeCodeUserAgent(apiKeyOptions, "9.9.9"), apiKeyOptions);

	const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
	let userAgent: string | null = null;
	const fetch = async (_url: any, init: any) => {
		userAgent = new Headers(init?.headers).get("user-agent");
		return new Response(JSON.stringify({ type: "error", error: { type: "x", message: "stop" } }), { status: 400 });
	};
	const model = {
		id: "claude-fable-5-2", name: "x", api: "anthropic-messages", provider: "anthropic",
		baseUrl: "https://api.anthropic.com", reasoning: false, input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
	};
	const options = withClaudeCodeUserAgent({ apiKey: "sk-ant-oat01-x", fetch, maxRetries: 0 }, "9.9.9");
	const stream = getApiProvider("anthropic-messages" as any)!.streamSimple(
		model as any, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as any, options,
	);
	await stream.result();
	assert.equal(userAgent, "claude-cli/9.9.9");
});
