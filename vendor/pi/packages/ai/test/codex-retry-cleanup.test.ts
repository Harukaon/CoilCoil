import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { stream, streamSimple } from "../src/api/openai-codex-responses.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import { openaiCodexProvider } from "../src/providers/openai-codex.ts";

const apiKey = `test.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } }),
).toString("base64")}.test`;
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });

function completedResponse(): Response {
	return new Response(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: "test-response",
				status: "completed",
				output: [],
				usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
			},
		})}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

describe("Codex selective upstream regressions", () => {
	it("keeps the existing provider and OAuth identity when restoring the label", () => {
		const provider = openaiCodexProvider();
		expect(provider.id).toBe("openai-codex");
		expect(provider.name).toBe("OpenAI Codex");
		expect(provider.auth?.oauth).toBeDefined();
	});

	// Regression for #11708 / #11725: successful sleeps must release abort listeners.
	it("releases backoff listeners after repeated SSE retries", async () => {
		const controller = new AbortController();
		let calls = 0;
		const result = await stream(getModel("openai-codex", "gpt-6.1-terra"), context, {
			apiKey,
			transport: "sse",
			signal: controller.signal,
			maxRetries: 3,
			fetch: async () => {
				calls++;
				return calls <= 3
					? new Response('{"error":{"message":"rate limited"}}', {
							status: 429,
							headers: { "retry-after-ms": "1" },
						})
					: completedResponse();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(calls).toBe(4);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("still cancels during a retry delay", async () => {
		const controller = new AbortController();
		const fetch = vi.fn(async () => new Response("rate limited", { status: 429, headers: { "retry-after": "30" } }));
		const pending = stream(getModel("openai-codex", "gpt-6.1-terra"), context, {
			apiKey,
			transport: "sse",
			maxRetries: 1,
			signal: controller.signal,
			fetch,
		}).result();
		await vi.waitFor(() => expect(getEventListeners(controller.signal, "abort")).toHaveLength(1));
		controller.abort();
		expect((await pending).stopReason).toBe("aborted");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it.each([
		["off", "none"],
		["minimal", "low"],
		["max", "max"],
	] as const)("sends Terra's supported effort for %s", async (reasoning, effort) => {
		let payload: unknown;
		const result = await streamSimple(getModel("openai-codex", "gpt-6.1-terra"), context, {
			apiKey,
			transport: "sse",
			reasoning: reasoning === "off" ? undefined : reasoning,
			onPayload: (body) => {
				payload = body;
			},
			fetch: async () => completedResponse(),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(payload).toMatchObject({ model: "gpt-6.1-terra", reasoning: { effort } });
	});
});
