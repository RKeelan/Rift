import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import { useApi } from "../hooks/useApi.ts";
import {
	answerTimings,
	NoAnswerError,
	SERVER_UNREACHABLE_MESSAGE,
	serverFetch,
	WRITE_UNANSWERED_MESSAGE,
} from "../serverFetch.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
});

/**
 * Test harness component that uses useApi and displays results.
 */
function ApiConsumer({ url, silent }: { url: string; silent?: boolean }) {
	const { request } = useApi();
	const [result, setResult] = useState<string>("idle");

	const doRequest = async () => {
		setResult("loading");
		const data = await request<{ value: string }>(
			url,
			silent ? { silent: true } : undefined,
		);
		setResult(data ? data.value : "null");
	};

	return (
		<div>
			<button type="button" onClick={doRequest}>
				Fetch
			</button>
			<span data-testid="result">{result}</span>
		</div>
	);
}

function renderApiConsumer(url = "/api/test", silent = false) {
	return render(
		<ErrorBannerProvider>
			<ApiConsumer url={url} silent={silent} />
		</ErrorBannerProvider>,
	);
}

describe("useApi", () => {
	test("returns parsed JSON on successful response", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify({ value: "success" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			),
		) as unknown as typeof fetch;

		renderApiConsumer();
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});

		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).toBe("success");
		});
	});

	test("returns null and shows error banner on non-2xx with error envelope", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						error: { code: "NOT_FOUND", message: "Resource not found" },
					}),
					{
						status: 404,
						headers: { "Content-Type": "application/json" },
					},
				),
			),
		) as unknown as typeof fetch;

		renderApiConsumer();
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});

		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).toBe("null");
		});
		expect(screen.getByRole("alert")).toBeDefined();
		expect(screen.getByText("Resource not found")).toBeDefined();
	});

	test("returns null and shows generic error on non-2xx without error envelope", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				new Response("Internal Server Error", {
					status: 500,
				}),
			),
		) as unknown as typeof fetch;

		renderApiConsumer();
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});

		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).toBe("null");
		});
		expect(screen.getByRole("alert")).toBeDefined();
		expect(screen.getByText("Request failed (500)")).toBeDefined();
	});

	test("returns null and shows network error on fetch failure", async () => {
		globalThis.fetch = mock(() =>
			Promise.reject(new Error("Failed to fetch")),
		) as unknown as typeof fetch;

		renderApiConsumer();
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});

		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).toBe("null");
		});
		expect(screen.getByRole("alert")).toBeDefined();
		expect(screen.getByText("Failed to fetch")).toBeDefined();
	});

	test("does not show error banner when silent option is true", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						error: { code: "FAIL", message: "Silent error" },
					}),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				),
			),
		) as unknown as typeof fetch;

		renderApiConsumer("/api/test", true);
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});

		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).toBe("null");
		});
		expect(screen.queryByRole("alert")).toBeNull();
	});
});

// A request that is never answered, as one to a computer that has gone to
// sleep, though it stops when aborted, as fetch does.
function unanswered(init?: RequestInit): Promise<Response> {
	return new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () =>
			reject(new DOMException("The operation was aborted.", "AbortError")),
		);
	});
}

function delayed(ms: number, response: () => Response): Promise<Response> {
	return new Promise((resolve) => setTimeout(() => resolve(response()), ms));
}

function ok(body: unknown = { value: "success" }) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

/**
 * Answers /api/test with `answer` and the server's health with `health`,
 * keeping each request's signal.
 */
function mockServer(
	answer: (init?: RequestInit) => Promise<Response>,
	health: (init?: RequestInit) => Promise<Response> = unanswered,
) {
	const signals: AbortSignal[] = [];
	const asked: string[] = [];
	globalThis.fetch = mock(
		(input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			asked.push(url);
			if (url.includes("/api/health")) return health(init);
			if (init?.signal) signals.push(init.signal);
			return answer(init);
		},
	) as unknown as typeof fetch;
	return { signals, asked };
}

describe("when the server doesn't answer", () => {
	const timings = { ...answerTimings };

	beforeEach(() => {
		answerTimings.probeAfterMs = 20;
		answerTimings.probeLimitMs = 30;
	});

	afterEach(() => {
		Object.assign(answerTimings, timings);
	});

	function UnreachableConsumer({ handle }: { handle: boolean }) {
		const { request } = useApi();
		const [result, setResult] = useState("idle");
		const doRequest = async () => {
			setResult("loading");
			let reason = "";
			const data = await request<{ value: string }>("/api/test", {
				onError: ({ status }) => {
					reason = `refused ${status}`;
				},
				onUnreachable: handle
					? (why) => {
							reason = why;
						}
					: undefined,
			});
			setResult(data ? data.value : `null ${reason}`.trim());
		};
		return (
			<div>
				<button type="button" onClick={doRequest}>
					Fetch
				</button>
				<span data-testid="result">{result}</span>
			</div>
		);
	}

	async function requestFrom(handle = true) {
		render(
			<ErrorBannerProvider>
				<UnreachableConsumer handle={handle} />
			</ErrorBannerProvider>,
		);
		await act(async () => {
			fireEvent.click(screen.getByText("Fetch"));
		});
		await waitFor(() => {
			expect(screen.getByTestId("result").textContent).not.toBe("loading");
		});
		return screen.getByTestId("result").textContent;
	}

	test("gives up on a request that never settles once the server fails to answer its health", async () => {
		const { signals } = mockServer(unanswered);

		expect(await requestFrom()).toBe("null timeout");
		// Aborted, so the browser lets the connection go.
		expect(signals[0].aborted).toBe(true);
		// The caller says so itself, so the banner doesn't.
		expect(screen.queryByRole("alert")).toBeNull();
	});

	test("says the server couldn't be reached in the banner when the caller doesn't", async () => {
		mockServer(unanswered);

		expect(await requestFrom(false)).toBe("null");
		expect(screen.getByRole("alert").textContent).toContain(
			SERVER_UNREACHABLE_MESSAGE,
		);
	});

	test("waits on a slow request for as long as the server answers its health", async () => {
		const { asked } = mockServer(
			() => delayed(150, () => ok()),
			async () => ok({ status: "ok" }),
		);

		expect(await requestFrom()).toBe("success");
		// Asked more than once, as the request waited.
		expect(
			asked.filter((url) => url.includes("/api/health")).length,
		).toBeGreaterThan(1);
	});

	test("asks nothing more of a server that answers in time", async () => {
		const { asked } = mockServer(async () => ok());

		expect(await requestFrom()).toBe("success");
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(asked.some((url) => url.includes("/api/health"))).toBe(false);
	});

	test("takes a failed fetch for no answer", async () => {
		mockServer(() => Promise.reject(new TypeError("Failed to fetch")));

		expect(await requestFrom()).toBe("null network");
	});

	test("takes a proxy's 502 for no answer", async () => {
		mockServer(async () => new Response("Bad Gateway", { status: 502 }));

		expect(await requestFrom()).toBe("null gateway");
	});

	test("takes Rift's own 5xx for a refusal", async () => {
		mockServer(
			async () =>
				new Response(
					JSON.stringify({
						error: { code: "GIT_ERROR", message: "git failed" },
					}),
					{
						status: 502,
						headers: {
							"Content-Type": "application/json",
							"Server-Timing": "app;dur=3.1",
						},
					},
				),
		);

		expect(await requestFrom()).toBe("null refused 502");
		expect(screen.getByRole("alert").textContent).toContain("git failed");
	});

	test("takes a server that answers its health with a proxy's 502 for unreachable", async () => {
		mockServer(unanswered, async () => new Response("", { status: 502 }));

		expect(await requestFrom()).toBe("null gateway");
	});
});

describe("serverFetch", () => {
	const timings = { ...answerTimings };

	beforeEach(() => {
		answerTimings.probeAfterMs = 20;
		answerTimings.probeLimitMs = 30;
	});

	afterEach(() => {
		Object.assign(answerTimings, timings);
		globalThis.fetch = originalFetch;
	});

	test("says that a write it gave up on may or may not have been made", async () => {
		mockServer(unanswered);

		const error = await serverFetch("/api/test", { method: "POST" }).catch(
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(NoAnswerError);
		expect((error as NoAnswerError).write).toBe(true);
		expect((error as NoAnswerError).message).toBe(WRITE_UNANSWERED_MESSAGE);
	});

	// An answer whose headers come, then the given pieces of its body, each
	// `gapMs` after the last, and then, unless `ends`, nothing more.
	function trickle(pieces: string[], gapMs: number, ends: boolean) {
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream({
				async start(controller) {
					for (const piece of pieces) {
						controller.enqueue(encoder.encode(piece));
						await new Promise((resolve) => setTimeout(resolve, gapMs));
					}
					if (ends) controller.close();
				},
			}),
			{ headers: { "Server-Timing": "app;dur=1.0" } },
		);
	}

	test("gives up on a body that stops arriving, though the server answers its health", async () => {
		const { asked } = mockServer(
			async () => trickle(['{"value":'], 0, false),
			async () => ok({ status: "ok" }),
		);

		const error = await serverFetch("/api/test").catch((err: unknown) => err);

		expect(error).toBeInstanceOf(NoAnswerError);
		expect((error as NoAnswerError).reason).toBe("timeout");
		// The body is waited on, not the server.
		expect(asked.some((url) => url.includes("/api/health"))).toBe(false);
	});

	test("reads a body that arrives in pieces, however long it takes in all", async () => {
		mockServer(async () => trickle(['{"val', 'ue":"su', 'ccess"}'], 30, true));

		const response = await serverFetch("/api/test");

		expect(await response.json()).toEqual({ value: "success" });
	});

	test("passes on the caller's own abort as fetch would", async () => {
		mockServer(unanswered);
		const controller = new AbortController();

		const pending = serverFetch("/api/test", { signal: controller.signal });
		controller.abort();
		const error = await pending.catch((err: unknown) => err);

		expect(error).toBeInstanceOf(DOMException);
		expect((error as DOMException).name).toBe("AbortError");
	});

	test("asks one question of the server for every request waiting on it", async () => {
		const { asked } = mockServer(unanswered);

		await Promise.all(
			[1, 2, 3].map((n) => serverFetch(`/api/test?n=${n}`).catch(() => null)),
		);

		expect(asked.filter((url) => url.includes("/api/health")).length).toBe(1);
	});
});
