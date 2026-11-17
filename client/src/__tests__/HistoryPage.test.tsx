import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import { SessionProvider } from "../contexts/SessionContext.tsx";
import { HistoryPage } from "../pages/HistoryPage.tsx";
import { answerTimings } from "../serverFetch.ts";

const originalFetch = globalThis.fetch;
const timings = { ...answerTimings };

beforeEach(() => {
	answerTimings.probeAfterMs = 20;
	answerTimings.probeLimitMs = 20;
	globalThis.localStorage.setItem("rift:selected-repo", "test-repo");
});

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
	Object.assign(answerTimings, timings);
	globalThis.localStorage.clear();
});

const COMMIT = {
	hash: "abc1234def5678",
	author: "Rift Test",
	date: new Date().toISOString(),
	subject: "Add a log",
};

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

// A request that is never answered, as one to a computer that has gone to
// sleep, though it stops when aborted, as fetch does.
function unanswered(init?: RequestInit): Promise<Response> {
	return new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () =>
			reject(new DOMException("The operation was aborted.", "AbortError")),
		);
	});
}

/**
 * Answers the log, a commit's files and a file's diff while `answering()`
 * holds, and otherwise leaves every request unanswered.
 */
function mockServer(answering: () => boolean) {
	globalThis.fetch = mock(
		(input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (!answering() || url.includes("/api/health")) return unanswered(init);
			if (url.includes("/api/git/log")) {
				return Promise.resolve(json({ commits: [COMMIT] }));
			}
			if (url.includes("/diff")) {
				return Promise.resolve(
					json({ diff: "@@ -0,0 +1 @@\n+entry 1\n", truncated: false }),
				);
			}
			return Promise.resolve(
				json({
					...COMMIT,
					files: [{ path: "log.txt", status: "A", additions: 1, deletions: 0 }],
				}),
			);
		},
	) as unknown as typeof fetch;
}

function renderHistory() {
	return render(
		<ErrorBannerProvider>
			<SessionProvider>
				<HistoryPage />
			</SessionProvider>
		</ErrorBannerProvider>,
	);
}

describe("HistoryPage when the server doesn't answer", () => {
	test("says in place of the log that the server couldn't be reached, and loads it from Try again", async () => {
		let answering = false;
		mockServer(() => answering);
		renderHistory();

		await screen.findByText("Couldn't reach the Rift server");
		expect(screen.queryByText("Loading...")).toBeNull();
		expect(screen.queryByText("No commits yet")).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));

		await screen.findByText("Add a log");
	});

	test("says the log couldn't be loaded, not that there are no commits, when the server refuses it", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				json({ error: { code: "GIT_ERROR", message: "git failed" } }, 500),
			),
		) as unknown as typeof fetch;
		renderHistory();

		await screen.findByText("Couldn't load history");
		expect(screen.queryByText("No commits yet")).toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("git failed");
	});

	test("says so in place of a commit's files and of a file's diff", async () => {
		let answering = true;
		mockServer(() => answering);
		renderHistory();
		const commit = await screen.findByText("Add a log");

		answering = false;
		fireEvent.click(commit);
		await screen.findByText("Couldn't reach the Rift server");
		expect(screen.queryByText("No changed files")).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		const entry = await screen.findByText("log.txt");

		answering = false;
		fireEvent.click(entry);
		await screen.findByText("Couldn't reach the Rift server");
		expect(screen.queryByText("No diff available")).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await screen.findByText("+entry 1");
	});

	test("does not show an earlier file's failure in the view of the file opened since", async () => {
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				// The first file's diff, and the server's health while it waits,
				// get no answer; everything else is answered at once.
				if (url.includes("/api/health")) return unanswered(init);
				if (url.includes("/diff") && url.includes("first.txt")) {
					return unanswered(init);
				}
				if (url.includes("/diff")) {
					return Promise.resolve(
						json({ diff: "@@ -0,0 +1 @@\n+second\n", truncated: false }),
					);
				}
				if (url.includes("/api/git/log")) {
					return Promise.resolve(
						json({ commits: [{ ...COMMIT, subject: "Add two files" }] }),
					);
				}
				return Promise.resolve(
					json({
						...COMMIT,
						subject: "Add two files",
						files: [
							{ path: "first.txt", status: "A", additions: 1, deletions: 0 },
							{ path: "second.txt", status: "A", additions: 1, deletions: 0 },
						],
					}),
				);
			},
		) as unknown as typeof fetch;
		renderHistory();
		fireEvent.click(await screen.findByText("Add two files"));
		fireEvent.click(await screen.findByText("first.txt"));
		await screen.findByText("Loading diff...");

		// Back before the first file's diff gives up, and open the second.
		fireEvent.click(screen.getByLabelText("Back to commit"));
		fireEvent.click(await screen.findByText("second.txt"));
		await screen.findByText("+second");

		// The first file's request gives up once the probe fails, about
		// 40 ms after it was sent.
		await new Promise((resolve) => setTimeout(resolve, 300));
		await waitFor(() => {
			expect(screen.getByText("+second")).toBeDefined();
		});
		expect(screen.queryByText("Couldn't reach the Rift server")).toBeNull();
	});
});

describe("HistoryPage's commit dates", () => {
	test("gives the last days of a commit's first year in months, not as no years", async () => {
		const DAY_MS = 24 * 60 * 60 * 1000;
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * DAY_MS - 60_000).toISOString();
		globalThis.fetch = mock((input: string | URL | Request) =>
			Promise.resolve(
				json({
					commits: String(input).includes("/api/git/log")
						? [
								{ ...COMMIT, hash: "a".repeat(40), date: daysAgo(45) },
								{ ...COMMIT, hash: "b".repeat(40), date: daysAgo(362) },
								{ ...COMMIT, hash: "c".repeat(40), date: daysAgo(365) },
							]
						: [],
				}),
			),
		) as unknown as typeof fetch;
		const { container } = renderHistory();

		await screen.findAllByText("Add a log");
		const dates = [...container.querySelectorAll(".history-commit-date")].map(
			(date) => date.textContent,
		);
		expect(dates).toEqual(["1mo ago", "11mo ago", "1y ago"]);
	});
});
