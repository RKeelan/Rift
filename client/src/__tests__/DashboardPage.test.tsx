import { afterEach, describe, expect, mock, test } from "bun:test";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import { SessionProvider } from "../contexts/SessionContext.tsx";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { answerTimings } from "../serverFetch.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
	globalThis.localStorage.clear();
});

function mockRepos(repos: { name: string; path: string }[]) {
	globalThis.fetch = mock(() =>
		Promise.resolve(
			new Response(JSON.stringify({ repos }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		),
	) as unknown as typeof fetch;
}

function LocationProbe() {
	return <div data-testid="location">{useLocation().pathname}</div>;
}

function renderDashboard() {
	return render(
		<MemoryRouter>
			<ErrorBannerProvider>
				<SessionProvider>
					<DashboardPage />
					<LocationProbe />
				</SessionProvider>
			</ErrorBannerProvider>
		</MemoryRouter>,
	);
}

describe("DashboardPage", () => {
	test("renders loading state initially", () => {
		globalThis.fetch = mock(
			() => new Promise(() => {}),
		) as unknown as typeof fetch;

		renderDashboard();

		expect(screen.getByText("Loading repositories...")).not.toBeNull();
	});

	test("renders empty state when no repositories exist", async () => {
		mockRepos([]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("No repositories found")).not.toBeNull();
		});

		expect(screen.getByText(/REPOS_ROOT/)).not.toBeNull();
	});

	test("suggests Tailscale when the server cannot be reached", async () => {
		globalThis.fetch = mock(() =>
			Promise.reject(new TypeError("Failed to fetch")),
		) as unknown as typeof fetch;

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Couldn't reach the Rift server")).not.toBeNull();
		});

		expect(screen.getByText(/Tailscale/)).not.toBeNull();
		expect(screen.queryByText(/REPOS_ROOT/)).toBeNull();
	});

	test("stops loading, and says the server may be asleep, when it never answers", async () => {
		const timings = { ...answerTimings };
		answerTimings.probeAfterMs = 20;
		answerTimings.probeLimitMs = 20;
		try {
			// Neither the list nor the server's health is ever answered, as by
			// a computer gone to sleep, though each stops when aborted.
			globalThis.fetch = mock(
				(_input: string | URL | Request, init?: RequestInit) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(
								new DOMException("The operation was aborted.", "AbortError"),
							),
						);
					}),
			) as unknown as typeof fetch;

			renderDashboard();
			expect(screen.getByText("Loading repositories...")).not.toBeNull();

			await screen.findByText("Couldn't reach the Rift server");
			expect(
				screen.getByText(
					"The computer running Rift may be asleep or off the tailnet",
				),
			).not.toBeNull();
			expect(screen.queryByText("Loading repositories...")).toBeNull();
			expect(screen.getByRole("button", { name: "Try again" })).not.toBeNull();
			// Said in place, not also in the banner.
			expect(screen.queryByRole("alert")).toBeNull();
		} finally {
			Object.assign(answerTimings, timings);
		}
	});

	test("does not blame REPOS_ROOT when the server refuses the request", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						error: { code: "FORBIDDEN", message: "Forbidden" },
					}),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				),
			),
		) as unknown as typeof fetch;

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Couldn't load repositories")).not.toBeNull();
		});

		expect(screen.queryByText(/REPOS_ROOT/)).toBeNull();
		expect(screen.queryByText(/Tailscale/)).toBeNull();
	});

	test("loads the repositories again from Try again", async () => {
		let calls = 0;
		globalThis.fetch = mock(() => {
			calls += 1;
			if (calls === 1) return Promise.reject(new TypeError("Failed to fetch"));
			return Promise.resolve(
				new Response(
					JSON.stringify({
						repos: [{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);
		}) as unknown as typeof fetch;

		renderDashboard();

		fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});
		expect(screen.queryByText("Couldn't reach the Rift server")).toBeNull();
	});

	test("groups repositories under their root", async () => {
		mockRepos([
			{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" },
			{ name: "RKeelan/OtherRepo", path: "/repos/RKeelan/OtherRepo" },
			{ name: "Notes/Journal", path: "/notes/Journal" },
		]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("RKeelan")).not.toBeNull();
		});

		expect(screen.getByText("Notes")).not.toBeNull();
		// Cards drop the root label their group header already carries.
		expect(screen.getByText("Rift")).not.toBeNull();
		expect(screen.getByText("OtherRepo")).not.toBeNull();
		expect(screen.getByText("Journal")).not.toBeNull();
		expect(screen.getByText("2")).not.toBeNull();
	});

	test("shows repository paths", async () => {
		mockRepos([{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("/repos/RKeelan/Rift")).not.toBeNull();
		});
	});

	test("selects a repository and opens its files", async () => {
		mockRepos([{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});

		fireEvent.click(screen.getByText("Rift"));

		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:selected-repo")).toBe(
				"RKeelan/Rift",
			);
		});
	});

	test("records the selection as a recent repository", async () => {
		mockRepos([{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});

		fireEvent.click(screen.getByText("Rift"));

		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:recent-repos")).toBe(
				JSON.stringify(["RKeelan/Rift"]),
			);
		});
		// The recents section names the root the group header would have supplied.
		expect(screen.getByText("Recent")).not.toBeNull();
		expect(screen.getByText("RKeelan/Rift")).not.toBeNull();
	});

	test("shows five recents before offering the rest", async () => {
		const names = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"];
		mockRepos(
			names.map((name) => ({
				name: `RKeelan/${name}`,
				path: `/repos/RKeelan/${name}`,
			})),
		);
		globalThis.localStorage.setItem(
			"rift:recent-repos",
			JSON.stringify(names.map((name) => `RKeelan/${name}`)),
		);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Recent")).not.toBeNull();
		});

		expect(screen.getByText("RKeelan/Five")).not.toBeNull();
		expect(screen.queryByText("RKeelan/Six")).toBeNull();

		fireEvent.click(screen.getByText("Show 2 more"));

		expect(screen.getByText("RKeelan/Six")).not.toBeNull();
		expect(screen.getByText("RKeelan/Seven")).not.toBeNull();

		fireEvent.click(screen.getByText("Show fewer"));

		expect(screen.queryByText("RKeelan/Six")).toBeNull();
	});

	test("drops recents the server no longer lists", async () => {
		mockRepos([{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }]);
		globalThis.localStorage.setItem(
			"rift:recent-repos",
			JSON.stringify(["RKeelan/Renamed", "RKeelan/Rift"]),
		);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("RKeelan/Rift")).not.toBeNull();
		});

		expect(screen.queryByText("RKeelan/Renamed")).toBeNull();
	});

	test("collapses a root and remembers it", async () => {
		mockRepos([
			{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" },
			{ name: "Notes/Journal", path: "/notes/Journal" },
		]);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});

		fireEvent.click(screen.getByText("RKeelan"));

		expect(screen.queryByText("Rift")).toBeNull();
		expect(screen.getByText("Journal")).not.toBeNull();
		expect(globalThis.localStorage.getItem("rift:collapsed-roots")).toBe(
			JSON.stringify(["RKeelan"]),
		);

		fireEvent.click(screen.getByText("RKeelan"));

		expect(screen.getByText("Rift")).not.toBeNull();
		expect(globalThis.localStorage.getItem("rift:collapsed-roots")).toBe("[]");
	});

	test("restores collapsed roots from a previous visit", async () => {
		mockRepos([
			{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" },
			{ name: "Notes/Journal", path: "/notes/Journal" },
		]);
		globalThis.localStorage.setItem(
			"rift:collapsed-roots",
			JSON.stringify(["Notes"]),
		);

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});

		expect(screen.queryByText("Journal")).toBeNull();
		expect(screen.getByText("Notes")).not.toBeNull();
	});

	test("ignores malformed collapsed-root storage", async () => {
		mockRepos([{ name: "RKeelan/Rift", path: "/repos/RKeelan/Rift" }]);
		globalThis.localStorage.setItem("rift:collapsed-roots", "not json");

		renderDashboard();

		await waitFor(() => {
			expect(screen.getByText("Rift")).not.toBeNull();
		});
	});
});

describe("DashboardPage session button", () => {
	const repo = { name: "Src/alpha", path: "/src/alpha" };

	function mockServer(
		canStartSessions: boolean,
		session: () => Response = () =>
			new Response(JSON.stringify({ started: true }), { status: 200 }),
		sessionLabel: string | null = "Claude - {name}",
	) {
		const calls: { url: string; body?: string }[] = [];
		globalThis.fetch = mock((url: string, init?: RequestInit) => {
			calls.push({ url, body: init?.body as string | undefined });
			if (url.endsWith("/api/sessions")) return Promise.resolve(session());
			return Promise.resolve(
				new Response(
					JSON.stringify({ repos: [repo], canStartSessions, sessionLabel }),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				),
			);
		}) as unknown as typeof fetch;
		return calls;
	}

	test("is left out when the server can't start sessions", async () => {
		mockServer(false);
		renderDashboard();
		await waitFor(() => {
			expect(screen.getByText("alpha")).not.toBeNull();
		});
		expect(screen.queryByRole("button", { name: "Claude - alpha" })).toBeNull();
	});

	test("starts a session in its repo and says so", async () => {
		const calls = mockServer(true);
		renderDashboard();
		const button = await screen.findByRole("button", {
			name: "Claude - alpha",
		});
		fireEvent.click(button);
		await screen.findByRole("button", { name: "Session started in alpha" });
		const post = calls.find((call) => call.url.endsWith("/api/sessions"));
		expect(JSON.parse(post?.body ?? "{}")).toEqual({ repo: "Src/alpha" });
		expect(screen.getByTestId("location").textContent).toBe("/");
	});

	test("has the default label when the server gives none", async () => {
		mockServer(true, undefined, null);
		renderDashboard();
		expect(
			await screen.findByRole("button", { name: "Start session in alpha" }),
		).not.toBeNull();
	});

	test("shows the server's reason when a session fails to start", async () => {
		mockServer(
			true,
			() =>
				new Response(
					JSON.stringify({
						error: {
							code: "SESSION_FAILED",
							message: "Windows Terminal is not installed.",
						},
					}),
					{ status: 500 },
				),
		);
		renderDashboard();
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Claude - alpha",
			}),
		);
		await screen.findByText("Windows Terminal is not installed.");
		expect(
			screen.getByRole("button", { name: "Claude - alpha" }),
		).not.toBeNull();
	});
});
