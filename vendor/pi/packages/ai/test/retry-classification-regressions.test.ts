import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";

describe("upstream retry classification regressions", () => {
	// #11057 / #11879, plus CoilCoil's existing gateway retry support.
	it.each([
		"HTTP 503: service unavailable",
		"stream disconnected before completion",
		"The request was cut short after the reply had begun",
		"upstream_error: ECONNRESET",
		"stream ended prematurely",
	])("retries transient failures: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	// #11057 / #11537: identifiers, byte limits and subscription caps are not HTTP outages.
	it.each([
		"Invalid request req_011CU503xyz",
		"Image exceeds 5242880 bytes",
		'429 {"error":{"code":"1308","message":"usage limit reached"}}',
		'429 {"error":{"code":1308,"message":"usage limit reached"}}',
		"429 subscription_sharing_workplace_individual_usage_limit_exceeded",
		"Server requested 5502s retry delay (max: 60s). 429 rate_limit_error",
	])("does not retry deterministic failures: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(false);
	});
});
