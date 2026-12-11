/**
 * TypeSafe and OpenRouter use the `{ model, state, questions }` body. Images
 * join `state` without replacing it (see {@link stateWithImages}): TypeSafe as
 * references to a top-level `assets` map, OpenRouter as `image_url` data URL
 * parts. Cloudflare optionally accepts image data URLs in its envelope.
 *
 * - `typesafe`: `POST {baseUrl}/v1/systemone` — TypeSafe and every System One
 *   server (OpenJEV, Kev, self-hosted Clef, OpenCode Zen, Command Code).
 * - `openrouter-decisions`: `POST {baseUrl}/decisions` under OpenRouter's
 *   `/api/alpha`; usage adds the billed `cost` in USD.
 * - `workers-ai-systemone`: Cloudflare Workers AI's `POST {baseUrl}/{model}`
 *   (`/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef`, or a proxy
 *   base URL without the placeholder). The body names the model by its last
 *   path segment (`clef`), adds a top-level array of base64 data URLs when
 *   images are supplied, and returns Cloudflare's `{ result, success, errors }`
 *   envelope or, from proxies, the bare System One body. The token travels as
 *   `Authorization: Bearer`; an account id is required only when `baseUrl`
 *   carries `<account>`. Gateway headers (`cf-aig-gateway-id`,
 *   `cf-aig-authorization`) come from the model's configured `headers`.
 * - `liquid-systemone`: Liquid AI's `POST {baseUrl}/decisions/v1/systemone`.
 *   Same body, verbatim model, plus a top-level array of base64 data URLs
 *   when images are supplied.
 * - `nace-systemone`: Nace's Drex at `POST {baseUrl}/v1/systemone`. The
 *   `liquid-systemone` body: Drex rejects TypeSafe's `assets` map, so images
 *   go in a top-level array of base64 data URLs. Drex also rejects any text
 *   holding a base64 media data URL, so each one in `state`, `instructions` or
 *   `criteria` is replaced by a description (see {@link describeMediaDataUrls}).
 */
import type { JudgmentConfig } from "@oh-my-pi/pi-catalog/types";
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { $env, isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { embeddedImageDataUrl } from "../images/shared";
import type { ImageContent } from "../types";
import {
	type BoxQuestion,
	idMap,
	type JsonValue,
	type JudgmentRequest,
	type Question,
	type Questions,
	type WireQuestions,
	tokenUsage,
} from "./types";
import {
	type DecodedJudgment,
	finiteNumber,
	isCanonicalAnswerKey,
	type JudgmentImageAssets,
	type JudgmentWire,
} from "./wire";

/**
 * Canonical route of each System One dialect, appended to the base URL when a
 * model's `judgment` override names no `route`.
 */
const SYSTEM_ONE_PATHS = {
	typesafe: "/v1/systemone",
	"openrouter-decisions": "/decisions",
} as const;

/**
 * The answers of `payload` for `questions`, or `undefined` when the payload is
 * not a System One response.
 *
 * Without a `judgment` override the answers are forwarded verbatim ({@link NativeJudge}
 * checks each against its question's type). With one, the discriminator is read
 * from `typeField` and compared against the question's canonical type through
 * `typeMap`, then normalized back to the canonical shape: the answer always
 * carries `type`, and canonical value keys are recovered from their wire keys
 * (`valueMap`), the consumed wire key deleted so callers never see both spellings.
 */
function decodeSystemOne(
	payload: unknown,
	questions: Questions,
	judgment: JudgmentConfig | undefined,
): DecodedJudgment | undefined {
	if (!isRecord(payload) || !isRecord(payload.answers)) return undefined;
	const usage = isRecord(payload.usage) ? payload.usage : {};
	const decodedUsage = tokenUsage(
		finiteNumber(usage[judgment?.usageMap?.input ?? "input_tokens"]),
		finiteNumber(usage[judgment?.usageMap?.output ?? "output_tokens"]),
		finiteNumber(usage[judgment?.usageMap?.cost ?? "cost"]),
	);
	const base = {
		model: typeof payload.model === "string" ? payload.model : undefined,
		refused: [],
		usage: decodedUsage,
	};
	if (judgment === undefined) return { ...base, answers: payload.answers };

	const typeField = judgment.typeField ?? "type";
	const typeMap = judgment.typeMap;
	const valueMap = judgment.valueMap;
	const answers: Record<string, unknown> = {};
	for (const id in questions) {
		const raw = payload.answers[id];
		const canonical = questions[id].type;
		if (
			!isRecord(raw) ||
			raw[typeField] !== (isCanonicalAnswerKey(canonical) ? (typeMap?.[canonical] ?? canonical) : canonical)
		) {
			continue;
		}
		const answer: Record<string, unknown> = { ...raw, type: canonical };
		if (typeField !== "type") delete answer[typeField];
		if (valueMap !== undefined) {
			for (const canonicalKey of Object.keys(valueMap) as ("choice" | "noul" | "score")[]) {
				const wireKey = valueMap[canonicalKey];
				if (answer[canonicalKey] === undefined && wireKey !== undefined && answer[wireKey] !== undefined) {
					answer[canonicalKey] = answer[wireKey];
					delete answer[wireKey];
				}
			}
		}
		answers[id] = answer;
	}
	return { ...base, answers };
}

/** The `questions` of `request` in `judgment`'s wire shape: the discriminator renamed and type-mapped when configured. */
function encodeQuestions(
	request: { questions: Questions },
	judgment: JudgmentConfig | undefined,
): Record<string, Record<string, unknown>> {
	const typeField = judgment?.typeField ?? "type";
	const typeMap = judgment?.typeMap;
	const questions: Record<string, Record<string, unknown>> = Object.create(null) as Record<
		string,
		Record<string, unknown>
	>;
	for (const id in request.questions) {
		if (!Object.hasOwn(request.questions, id)) continue;
		const question = request.questions[id];
		const wire: Record<string, unknown> = {
			...question,
			[typeField]: isCanonicalAnswerKey(question.type) ? (typeMap?.[question.type] ?? question.type) : question.type,
		};
		if (typeField !== "type") delete wire.type;
		questions[id] = wire;
	}
	return questions;
}

/** A System One dialect posting the request to `path` under the base URL with the key as bearer, in `judgment`'s shape. */
function systemOneWire(path: string, judgment?: JudgmentConfig): JudgmentWire {
	return {
		target: (baseUrl, _model, key) => ({ url: `${baseUrl}${path}`, token: key }),
		encode: (request: JudgmentRequest<Questions>, model) => ({
			state: request.state,
			model,
			questions: encodeQuestions(request, judgment),
		}),
		decode: (payload, request) => decodeSystemOne(payload, request.questions, judgment),
	};
}

/**
 * The System One dialect of `api` with `model.judgment`'s overrides applied:
 * its own route unless `judgment.route` names another, and its encode/decode
 * rewritten by the type/value/usage maps.
 *
 * @throws ConfigurationError when the API does not speak a System One dialect,
 * so an override can be neither applied nor silently ignored.
 */
export function systemOneWireFor(api: string, judgment: JudgmentConfig): JudgmentWire {
	const path = judgment.route ?? SYSTEM_ONE_PATHS[api as keyof typeof SYSTEM_ONE_PATHS];
	if (path === undefined) {
		throw new AIError.ConfigurationError(
			`judgment overrides are not supported for api "${api}"; only System One dialects (${Object.keys(SYSTEM_ONE_PATHS).join(", ")}) accept them`,
		);
	}
	return systemOneWire(path, judgment);
}

/**
 * `state` with `items` added and every original value kept: arrays gain them at the end, objects
 * under the first free `__omp_judgment_images[_N]` key, and a string root becomes `[state, ...items]`.
 */
function stateWithImages(state: JudgmentRequest["state"], items: readonly JsonValue[]): JudgmentRequest["state"] {
	if (Array.isArray(state)) return [...state, ...items];
	if (!isRecord(state)) return [state, ...items];
	const baseKey = "__omp_judgment_images";
	let key = baseKey;
	for (let suffix = 1; Object.hasOwn(state, key); suffix++) key = `${baseKey}_${suffix}`;
	return { ...state, [key]: items };
}

function* jsonStrings(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	else if (Array.isArray(value)) for (const item of value) yield* jsonStrings(item);
	else if (isRecord(value)) for (const key in value) yield* jsonStrings(value[key]);
}

/**
 * The subset of `assets` that `request` references. TypeSafe substitutes a reference wherever it
 * occurs as text in a string of `state`, a question's `instructions`, or its `criteria` (never in
 * object keys) and rejects a request carrying an unreferenced asset.
 */
export function referencedImageAssets(request: JudgmentRequest, assets: JudgmentImageAssets): JudgmentImageAssets {
	const pending = new Set(Object.keys(assets));
	const visit = (value: unknown): void => {
		for (const text of jsonStrings(value)) {
			if (pending.size === 0) return;
			for (const reference of pending) if (text.includes(reference)) pending.delete(reference);
		}
	};
	visit(request.state);
	for (const id in request.questions) {
		const question = request.questions[id];
		visit(question.instructions);
		if (question.type !== "box") visit(question.criteria);
	}
	// `fromEntries` defines own properties, so a `__proto__` reference stays an ordinary key.
	return Object.fromEntries(Object.entries(assets).filter(([reference]) => !pending.has(reference)));
}

interface SystemOneImageAsset {
	type: "image";
	format: "png" | "jpeg";
	data_base64: string;
}

function encodeSystemOneImage(image: ImageContent): SystemOneImageAsset {
	const mimeType = image.mimeType.toLowerCase();
	return {
		type: "image",
		format: mimeType === "image/png" ? "png" : "jpeg",
		data_base64: Buffer.from(image.data, "base64").toString("base64"),
	};
}

type WireQuestion = Exclude<Question, BoxQuestion> | Omit<BoxQuestion, "image">;

/** `questions` as System One takes them: a box question's `image` only names the image its edges measure locally. */
function wireQuestions(questions: Questions | WireQuestions): Record<string, WireQuestion | Record<string, unknown>> {
	const wire: Record<string, WireQuestion | Record<string, unknown>> = idMap();
	for (const id in questions) {
		const question = questions[id];
		wire[id] = question.type === "box" ? { type: "box", instructions: question.instructions } : question;
	}
	return wire;
}

/** Path TypeSafe's System One wire posts to, shared by every System One server. */
export const TYPESAFE_JUDGMENT_ROUTE = "/v1/systemone";

/** Path TypeSafe's System One wire posts to, shared by every System One server. */
export const TYPESAFE_JUDGMENT_ROUTE = "/v1/systemone";

/** TypeSafe's own route, shared by every System One server. */
export const typesafeWire: JudgmentWire = {
	...systemOneWire(TYPESAFE_JUDGMENT_ROUTE),
	images: { mimeTypes: ["image/png", "image/jpeg"] },
	supportsImageAssets: true,
	imagesRequireOptIn: true,
	imageHeaders: { "TypeSafe-Danger-Zone-Images": "true" },
	ignoresImageDetail: true,
	boxes: true,
	encode(request, model, imageAssets) {
		const suppliedAssets = Object.entries(imageAssets ?? {});
		const images = request.images ?? [];
		if (suppliedAssets.length === 0 && images.length === 0) {
			return { state: request.state, model, questions: wireQuestions(request.questions) };
		}

		const assets: Record<string, SystemOneImageAsset> = Object.fromEntries(
			suppliedAssets.map(([reference, image]) => [reference, encodeSystemOneImage(image)]),
		);
		const references: string[] = [];
		for (const image of images) {
			let reference = crypto.randomUUID();
			while (Object.hasOwn(assets, reference)) reference = crypto.randomUUID();
			assets[reference] = encodeSystemOneImage(image);
			references.push(reference);
		}

		return {
			state: references.length ? stateWithImages(request.state, references) : request.state,
			model,
			questions: wireQuestions(request.questions),
			assets,
		};
	},
};

/** OpenRouter Decisions: System One body under `/api/alpha`, with image parts preserved in state. */
export const openrouterDecisionsWire: JudgmentWire = {
	...systemOneWire("/decisions"),
	images: {},
	imagesRequireOptIn: true,
	boxes: true,
	encode(request, model) {
		const imageParts: JsonValue[] = (request.images ?? []).map(image => ({
			type: "image_url",
			image_url: {
				url: embeddedImageDataUrl(image),
				...(image.detail !== undefined ? { detail: image.detail === "original" ? "auto" : image.detail } : {}),
			},
		}));
		return {
			state: imageParts.length ? stateWithImages(request.state, imageParts) : request.state,
			model,
			questions: wireQuestions(request.questions),
		};
	},
};

/** Cloudflare Workers AI decision models (Clef) through the account-scoped `ai/run` route or a proxy. */
export const workersAiWire: JudgmentWire = {
	// Clef's `images` extension: https://developers.cloudflare.com/workers-ai/models/clef/
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxCount: 4,
		maxBytes: 4 * 1024 * 1024,
		maxTotalBytes: 8 * 1024 * 1024,
		maxPixels: 16_000_000,
	},
	target(baseUrl, model, key) {
		const credential = parseCloudflareCredential(key);
		const token = credential?.token ?? key;
		if (!baseUrl.includes("<account>")) {
			return { url: `${baseUrl}/${model}`, token };
		}
		const accountId = credential?.accountId ?? $env.CLOUDFLARE_ACCOUNT_ID?.trim();
		if (!accountId) {
			throw new AIError.ConfigurationError(
				"Cloudflare account ID is required: log in to Cloudflare Workers AI again or set CLOUDFLARE_ACCOUNT_ID",
			);
		}
		return { url: `${baseUrl.replace("<account>", accountId)}/${model}`, token };
	},
	encode: (request, model) => ({
		state: request.state,
		model: model.slice(model.lastIndexOf("/") + 1),
		questions: request.questions,
		...(request.images?.length ? { images: request.images.map(embeddedImageDataUrl) } : {}),
	}),
	decode: (payload, request) =>
		isRecord(payload)
			? (decodeSystemOne(payload.result, request.questions, undefined) ??
				decodeSystemOne(payload, request.questions, undefined))
			: undefined,
};

/** The verbatim body plus, when images are supplied, a top-level array of their base64 data URLs. */
function encodeWithImageDataUrls(request: JudgmentRequest, model: string): Record<string, unknown> {
	return {
		state: request.state,
		model,
		questions: wireQuestions(request.questions),
		...(request.images?.length ? { images: request.images.map(embeddedImageDataUrl) } : {}),
	};
}

/** Liquid AI decision models (`d1.2`, `d1.2-ultra`, and the deprecated `d1.1` and `d1-ultra`). */
export const liquidWire: JudgmentWire = {
	...systemOneWire("/decisions/v1/systemone"),
	// https://docs.liquid.ai/lfm/models/d1.md#image-requirements: JPEG, PNG and WebP only (the API answers
	// a GIF with 422). The documented 4.5 MB cap covers the whole JSON body; 3 MB of images is 4 MB as
	// base64, leaving room for state and questions.
	images: {
		mimeTypes: ["image/jpeg", "image/png", "image/webp"],
		maxCount: 8,
		maxTotalBytes: 3_000_000,
		maxTotalPatches: 10_000,
	},
	encode: encodeWithImageDataUrls,
};

/**
 * A base64 data URL of an image, audio, video or PDF type, as Drex finds it in any string of `state`,
 * `instructions` or `criteria` (case-insensitive, anywhere in the string, even with an empty payload) to
 * answer 422 `is media (image/png data URL)`. Other types, such as `text/plain`, pass.
 */
const MEDIA_DATA_URL =
	/data:((?:image|audio|video)\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*|application\/pdf)(?:;[^;,\s]*)*;base64,[A-Za-z0-9+/=_-]*/gi;

/** `value` with each media data URL in its strings, never its keys, replaced by `[<type> base64 data URL]`. */
function describeMediaDataUrls(value: unknown): unknown {
	if (typeof value === "string") return value.replace(MEDIA_DATA_URL, "[$1 base64 data URL]");
	if (Array.isArray(value)) return value.map(describeMediaDataUrls);
	if (!isRecord(value)) return value;
	// `fromEntries` defines own properties, so a `__proto__` key stays an ordinary key.
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describeMediaDataUrls(item)]));
}

/** Nace Drex decision models (`drex-max-v1.1`, `drex-max-finance`, `drex-v2.0`). */
export const naceWire: JudgmentWire = {
	...systemOneWire("/v1/systemone"),
	// https://console.nace.ai/docs/drex/api-reference/systemone: at most 8 images of at most 40 megapixels,
	// with state, questions and images serialized together at most 4 MiB; 3 MB of images is 4 MB as base64,
	// leaving room for state and questions.
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxCount: 8,
		maxTotalBytes: 3_000_000,
		maxPixels: 40_000_000,
	},
	encode: (request, model) =>
		encodeWithImageDataUrls(
			{
				...request,
				state: describeMediaDataUrls(request.state) as JudgmentRequest["state"],
				questions: describeMediaDataUrls(request.questions) as Questions,
			},
			model,
		),
};
