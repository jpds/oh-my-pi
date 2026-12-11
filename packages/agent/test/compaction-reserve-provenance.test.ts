import { describe, expect, it } from "bun:test";
import {
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	effectiveReserveTokens,
	resolveBudgetReserveTokens,
	resolveThresholdTokens,
	shouldCompact,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";

const defaulted: CompactionSettings = { enabled: true, thresholdPercent: -1, keepRecentTokens: 20000 };
const cw = 19000;

/** Asserts the budget reserve, the threshold it implies, and that compaction triggers one token past it. */
function expectBudget(settings: CompactionSettings, reserve: number): void {
	expect(resolveBudgetReserveTokens(cw, settings)).toBe(reserve);
	expect(resolveThresholdTokens(cw, settings)).toBe(cw - reserve);
	expect(shouldCompact(cw - reserve, cw, settings)).toBe(false);
	expect(shouldCompact(cw - reserve + 1, cw, settings)).toBe(true);
}

describe("compaction reserve provenance", () => {
	it("honors an explicit reserve equal to the default on a small window", () => {
		// Proportional would be floor(19000 * 0.15) = 2850, but the user chose 16384.
		const settings = { ...defaulted, reserveTokens: 16384 };
		expect(effectiveReserveTokens(cw, settings)).toBe(16384);
		expectBudget(settings, 16384);
	});

	it.each([
		["omitted", defaulted],
		// Spreading the defaults must not materialize reserveTokens.
		["spread from defaults", { ...DEFAULT_COMPACTION_SETTINGS, thresholdPercent: -1 }],
	])("replaces a defaulted reserve (%s) with the proportional fallback", (_name, settings) => {
		expect(settings.reserveTokens).toBeUndefined();
		expect(effectiveReserveTokens(cw, settings)).toBe(16384);
		expectBudget(settings, 2850);
	});

	it("caps the defaulted reserve at the absolute default for a local-only policy", () => {
		// No method summarizes, so nothing needs the 15% a summary prompt would occupy.
		const settings: CompactionSettings = {
			enabled: true,
			thresholdPercent: -1,
			localMethodsOnly: true,
			keepRecentTokens: 20000,
		};
		expect(effectiveReserveTokens(200_000, settings)).toBe(16384);
		expect(resolveThresholdTokens(200_000, settings)).toBe(183_616);
		// The cap is absolute, not a share: a 1M window keeps the same floor.
		expect(effectiveReserveTokens(1_000_000, settings)).toBe(16384);
		// Small windows still recover the proportional reserve.
		expect(resolveBudgetReserveTokens(19_000, settings)).toBe(2850);
	});

	it("honors an explicit reserve below the proportional floor for a local-only policy", () => {
		const settings: CompactionSettings = {
			enabled: true,
			thresholdPercent: -1,
			localMethodsOnly: true,
			reserveTokens: 8000,
			keepRecentTokens: 20000,
		};
		expect(effectiveReserveTokens(200_000, settings)).toBe(8000);
		expect(resolveThresholdTokens(200_000, settings)).toBe(192_000);
		// A policy that can summarize keeps the 15% floor over the same value.
		expect(effectiveReserveTokens(200_000, { ...settings, localMethodsOnly: false })).toBe(30_000);
	});

	it("clamps the proportional fallback to >= 1 and the threshold below the window on tiny windows", () => {
		for (let window = 1; window <= 10; window++) {
			expect(resolveBudgetReserveTokens(window, defaulted)).toBeGreaterThanOrEqual(1);
			expect(resolveThresholdTokens(window, defaulted)).toBeLessThan(window);
		}
		// floor(6 * 0.15) = 0 clamps to 1.
		expect(resolveBudgetReserveTokens(6, defaulted)).toBe(1);
		expect(resolveThresholdTokens(6, defaulted)).toBe(5);
		expect(resolveBudgetReserveTokens(1, defaulted)).toBe(1);
		expect(resolveThresholdTokens(1, defaulted)).toBe(0);
	});

	it("recovers an explicit reserve that exceeds the window to the proportional reserve", () => {
		const settings = { ...defaulted, reserveTokens: 90000 };
		expect(effectiveReserveTokens(16385, settings)).toBe(90000);
		expect(resolveBudgetReserveTokens(16385, settings)).toBe(2457); // floor(16385 * 0.15)
	});
});
