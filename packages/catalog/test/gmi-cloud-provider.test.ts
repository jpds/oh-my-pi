import { describe, expect, test } from "bun:test";
import { providerEntry, seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import { gmiCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const SEED_IDS = seedModels<"openai-completions">("gmi-cloud").map(model => model.id);

describe("GMI Cloud provider", () => {
	test("static seed covers the descriptor's default model", () => {
		// Without the seed, a regen without GMI_API_KEY bundles nothing and the default is unresolvable at boot.
		expect(providerEntry("gmi-cloud")).toMatchObject({
			defaultModel: "deepseek-ai/DeepSeek-V4-Flash",
			envVars: ["GMI_API_KEY"],
			dynamicModelsAuthoritative: true,
		});
		expect(SEED_IDS).toContain("deepseek-ai/DeepSeek-V4-Flash");
	});

	// `/v1/models` returns bare `{id}` rows: intrinsic capabilities come from the canonical index,
	// never another provider's pricing.
	test("dynamic discovery recovers canonical params without borrowing pricing", async () => {
		const index = getBundledModelReferenceIndex();
		const resold = [...index.exact.values()].find(model => {
			if (model.provider === "gmi-cloud" || !model.id.includes("/") || SEED_IDS.includes(model.id)) return false;
			const ref = resolveModelReference(model.id, index);
			return ref?.reasoning === true && ref.thinking?.mode === "effort" && (ref.contextWindow ?? 0) > 0;
		})!;
		const { fetch } = listFetch([{ id: resold.id }, { id: "gmi-only/nonexistent-model" }]);
		const models = await discoverById(gmiCloudModelManagerOptions({ apiKey: "test-key", fetch }));

		expect(models.get(resold.id)).toMatchObject({
			contextWindow: resolveModelReference(resold.id, index)?.contextWindow ?? null,
			reasoning: true,
			thinking: { mode: "effort" },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const unknown = models.get("gmi-only/nonexistent-model");
		expect(unknown?.contextWindow).toBeNull();
		expect(unknown?.reasoning).toBeUndefined();
	});

	// GMI's KDL only authors the seeded DeepSeek-V4-Flash ladder; dropping the
	// reference's tiers would rebuild resold reasoning ids from class defaults.
	test("discovery keeps the reference's thinking ladder for resold reasoning ids", async () => {
		const index = getBundledModelReferenceIndex();
		const resold = [...index.exact.values()].find(model => {
			if (model.provider === "gmi-cloud" || !model.id.includes("/")) return false;
			if (GMI_CLOUD_SEED_MODELS.some(seed => seed.id === model.id)) return false;
			const ref = resolveModelReference(model.id, index);
			return ref?.reasoning === true && ref.thinking?.mode === "effort" && (ref.contextWindow ?? 0) > 0;
		});
		if (!resold) {
			throw new Error("no bundled resold reasoning model available to exercise canonical recovery");
		}

		const fetch = (async () =>
			new Response(JSON.stringify({ object: "list", data: [{ id: resold.id, owned_by: "public" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as unknown as typeof globalThis.fetch;

		const options = gmiCloudModelManagerOptions({ apiKey: "test-key", fetch });
		const models = (await options.fetchDynamicModels?.()) ?? [];
		const recovered = models.find(model => model.id === resold.id);
		const canonical = resolveModelReference(resold.id, index);

		expect(recovered?.reasoning).toBe(true);
		// The exact copied ladder, not a generic class guess: every effort the
		// reference authors must survive discovery.
		expect(recovered?.thinking).toEqual(canonical?.thinking);
	});
});
