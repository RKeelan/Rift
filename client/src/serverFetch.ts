import { apiUrl } from "./apiUrl.ts";

/**
 * Why a request got no answer from Rift: the server stopped answering
 * ("timeout"), the request failed before any answer came, as when the name
 * doesn't resolve with Tailscale off ("network"), or a proxy in front of Rift,
 * such as `tailscale serve`, answered that it couldn't reach it ("gateway").
 */
export type NoAnswerReason = "timeout" | "network" | "gateway";

export const SERVER_UNREACHABLE_MESSAGE = "Couldn't reach the Rift server";
// A write the server didn't answer may have been made all the same: giving up
// on the request doesn't stop the server.
export const WRITE_UNANSWERED_MESSAGE =
	"The Rift server didn't answer, so the change may or may not have been made";

/** A request that got no answer from Rift. */
export class NoAnswerError extends Error {
	readonly reason: NoAnswerReason;
	// Whether the request would have changed something, which may have
	// happened even though no answer came.
	readonly write: boolean;

	constructor(reason: NoAnswerReason, write: boolean) {
		super(write ? WRITE_UNANSWERED_MESSAGE : SERVER_UNREACHABLE_MESSAGE);
		this.name = "NoAnswerError";
		this.reason = reason;
		this.write = write;
	}
}

/**
 * How long a request waits before asking whether the server still answers,
 * and how long that question waits for its answer. A request is given up on
 * only when the server fails to answer `/api/health`, which does no work, so
 * a slow endpoint on a server that still answers is never given up on, however
 * long git takes. Mutable so tests can shorten them.
 */
export const answerTimings = {
	probeAfterMs: 2000,
	probeLimitMs: 5000,
};

// Rift writes its whole answer at once, after its work is done, so once the
// headers have come the body waits only on the network. A body that brings
// nothing for as long as a request waits before giving up on the server is
// given up on too, as a server gone to sleep mid-answer.
function bodyStallMs(): number {
	return answerTimings.probeAfterMs + answerTimings.probeLimitMs;
}

const GATEWAY_STATUSES = new Set([502, 503, 504]);

// Statuses whose response can have no body.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// Rift marks every /api response with Server-Timing, and never answers 502,
// 503 or 504 itself, so one of those without the mark came from a proxy that
// couldn't reach Rift.
function fromGateway(response: Response): boolean {
	return (
		GATEWAY_STATUSES.has(response.status) &&
		!/\bapp;dur=/.test(response.headers.get("server-timing") ?? "")
	);
}

function isWrite(method: string | undefined): boolean {
	return !["GET", "HEAD", "OPTIONS"].includes((method ?? "GET").toUpperCase());
}

// One question answers every request waiting at the time.
let probe: Promise<NoAnswerReason | null> | null = null;

/** Asks the server whether it answers: null if it does, or why it doesn't. */
function askServer(): Promise<NoAnswerReason | null> {
	if (probe) return probe;
	const asking = (async (): Promise<NoAnswerReason | null> => {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			answerTimings.probeLimitMs,
		);
		try {
			const response = await fetch(apiUrl("/api/health"), {
				cache: "no-store",
				signal: controller.signal,
			});
			// Any answer from Rift will do, a refusal included.
			return fromGateway(response) ? "gateway" : null;
		} catch {
			return controller.signal.aborted ? "timeout" : "network";
		} finally {
			clearTimeout(timer);
		}
	})();
	probe = asking;
	void asking.finally(() => {
		if (probe === asking) probe = null;
	});
	return asking;
}

/**
 * Reads a response's body whole, calling `onStall` once no bytes have come
 * for `bodyStallMs()`, and rejecting with the signal's reason once it aborts.
 */
async function readBody(
	response: Response,
	signal: AbortSignal,
	onStall: () => void,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	// A body that stops arriving may never end its read, so the read races
	// the signal rather than waiting on the stream to give up.
	const aborted = new Promise<never>((_resolve, reject) => {
		if (signal.aborted) reject(signal.reason);
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
	aborted.catch(() => {});
	const chunks: Uint8Array[] = [];
	let length = 0;
	let stall = setTimeout(onStall, bodyStallMs());
	try {
		for (;;) {
			const { done, value } = await Promise.race([reader.read(), aborted]);
			if (done) break;
			chunks.push(value);
			length += value.length;
			clearTimeout(stall);
			stall = setTimeout(onStall, bodyStallMs());
		}
	} catch (err) {
		void reader.cancel().catch(() => {});
		throw err;
	} finally {
		clearTimeout(stall);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

/**
 * Sends a request to Rift's API, as `fetch` does, for a path under `/api`,
 * and reads its answer whole. It rejects with a NoAnswerError when no answer
 * comes from Rift: when the request fails before an answer, when a proxy
 * answers that it couldn't reach Rift, when the request has waited
 * `probeAfterMs` for its headers and the server then fails to answer
 * `/api/health` within `probeLimitMs`, or when its body then stops arriving
 * for as long as those two together. A caller's own signal aborts the
 * request as it would `fetch`.
 */
export async function serverFetch(
	path: string,
	init: RequestInit = {},
): Promise<Response> {
	const write = isWrite(init.method);
	const unanswered = new AbortController();
	const signal = init.signal
		? AbortSignal.any([init.signal, unanswered.signal])
		: unanswered.signal;
	let reason: NoAnswerReason | null = null;
	// Set once the headers have come, after which the server is not asked
	// again, and the body is waited on instead.
	let answered = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const giveUp = (why: NoAnswerReason) => {
		reason = why;
		unanswered.abort();
	};

	const check = async () => {
		timer = undefined;
		const answer = await askServer();
		if (answered || signal.aborted) return;
		if (answer === null) {
			timer = setTimeout(check, answerTimings.probeAfterMs);
		} else {
			giveUp(answer);
		}
	};
	timer = setTimeout(check, answerTimings.probeAfterMs);

	try {
		const response = await fetch(apiUrl(path), { ...init, signal });
		answered = true;
		clearTimeout(timer);
		if (fromGateway(response)) {
			void response.body?.cancel().catch(() => {});
			throw new NoAnswerError("gateway", write);
		}
		const body = await readBody(response, signal, () => giveUp("timeout"));
		return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	} catch (err) {
		if (err instanceof NoAnswerError || init.signal?.aborted) throw err;
		if (reason !== null) throw new NoAnswerError(reason, write);
		// fetch rejects with a TypeError when no answer came at all, and a
		// body read does when the connection drops mid-answer.
		if (err instanceof TypeError) throw new NoAnswerError("network", write);
		throw err;
	} finally {
		answered = true;
		clearTimeout(timer);
	}
}

/** What a screen tells the user about why the server didn't answer. */
export function noAnswerHint(reason: NoAnswerReason): string {
	switch (reason) {
		case "network":
			return "Check that Tailscale is connected on this device";
		case "gateway":
			return "Tailscale reached the computer running Rift, but Rift didn't answer";
		case "timeout":
			return "The computer running Rift may be asleep or off the tailnet";
	}
}
