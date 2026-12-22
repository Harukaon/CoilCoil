import { describe, expect, it } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { Model, SimpleStreamOptions } from "../src/types.ts";

interface Payload {
	temperature?: number;
	thinking?: { type: string; budget_tokens?: number };
	output_config?: { effort?: string };
	messages?: Array<{ role: string; output_config?: { effort?: string } }>;
}

async function capture(model: Model<"anthropic-messages">, options: SimpleStreamOptions): Promise<Payload> {
	let captured: Payload | undefined;
	await streamSimple(
		model,
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		{
			...options,
			apiKey: "test-key",
			onPayload: (payload) => {
				captured = payload as Payload;
				throw new Error("Captured before network request");
			},
		},
	).result();
	if (!captured) throw new Error("Request payload was not generated");
	return captured;
}

describe("selected upstream model request compatibility", () => {
	it("uses Fable 5.2 adaptive thinking and per-message effort", async () => {
		const payload = await capture(getModel("anthropic", "claude-fable-5-2"), { reasoning: "max" });
		expect(payload.thinking?.type).toBe("adaptive");
		expect(payload.messages?.at(-1)).toMatchObject({ role: "system", output_config: { effort: "max" } });
	});

	it.each(["minimax", "minimax-cn"] as const)("uses adaptive effort for %s M3.1 Flash", async (provider) => {
		const payload = await capture(getModel(provider, "MiniMax-M3.1-Flash"), { reasoning: "xhigh" });
		expect(payload.thinking?.type).toBe("adaptive");
		expect(payload.thinking?.budget_tokens).toBeUndefined();
		expect(payload.output_config?.effort).toBe("xhigh");
	});

	it("omits unsupported temperature on Sonnet 5", async () => {
		const payload = await capture(getModel("anthropic", "claude-sonnet-5"), { temperature: 0.5 });
		expect(payload.temperature).toBeUndefined();
	});
});
