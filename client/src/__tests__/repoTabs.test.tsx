import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import { RepoStrip } from "../components/RepoStrip.tsx";
import { SessionShell } from "../components/SessionShell.tsx";
import { SessionProvider, useSession } from "../contexts/SessionContext.tsx";

const originalFetch = globalThis.fetch;

/**
 * Stands in for Chrome's close watcher, as measured on Android: a Back gesture
 * goes to the latest watcher, which is then used up, and with none it leaves
 * the app. The real routing of the gesture can only be proved on a device.
 */
class FakeCloseWatcher {
	static armed: FakeCloseWatcher[] = [];
	onclose: ((event: Event) => void) | null = null;
	constructor() {
		FakeCloseWatcher.armed.push(this);
	}
	destroy() {
		FakeCloseWatcher.armed = FakeCloseWatcher.armed.filter(
			(watcher) => watcher !== this,
		);
	}
}

const windowGlobals = globalThis as unknown as { CloseWatcher?: unknown };
const realUserAgent = navigator.userAgent;

function setUserAgent(value: string) {
	Object.defineProperty(navigator, "userAgent", {
		value,
		configurable: true,
	});
}

// A Back gesture: true when the app took it, false when it left the app.
function pressBack(): boolean {
	const watcher = FakeCloseWatcher.armed.at(-1);
	if (watcher === undefined) return false;
	act(() => {
		watcher.destroy();
		watcher.onclose?.(new Event("close"));
	});
	return true;
}

beforeEach(() => {
	globalThis.localStorage.clear();
	FakeCloseWatcher.armed = [];
	windowGlobals.CloseWatcher = FakeCloseWatcher;
	setUserAgent("Mozilla/5.0 (Linux; Android 15) Chrome/156.0 Mobile");
});

afterEach(() => {
	cleanup();
	delete windowGlobals.CloseWatcher;
	setUserAgent(realUserAgent);
	globalThis.fetch = originalFetch;
	globalThis.localStorage.clear();
});

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

interface Repo {
	// The working tree, whose every file shows as modified, with no diff.
	files: Record<string, string>;
	// The modification time every file reads with, 1 unless set.
	mtimeMs?: number;
}

const REPOS: Record<string, Repo> = {
	"root/one": { files: { "one.md": "one\n" } },
	"root/two": { files: { "two.md": "two\n" } },
};

/**
 * A server holding the repos named. An action that names a repo it doesn't
 * hold answers 404. Stages are recorded with the repo they were sent for.
 */
function fakeServer(repos: Record<string, Repo> = structuredClone(REPOS)) {
	const server = {
		repos,
		requests: [] as string[],
		stages: [] as { repo: string; path: string }[],
		readsOf(repo: string) {
			const name = encodeURIComponent(repo);
			return server.requests.filter((request) =>
				request.includes(`repo=${name}`),
			);
		},
	};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://localhost");
		server.requests.push(`${url.pathname}${url.search}`);
		const name = url.searchParams.get("repo") ?? "";
		const repo = server.repos[name];
		if (url.pathname === "/api/repos") {
			return json({
				repos: Object.keys(server.repos).map((repoName) => ({
					name: repoName,
					path: `/repos/${repoName}`,
				})),
			});
		}
		if (!repo) {
			return json(
				{ error: { code: "NOT_FOUND", message: "Repository not found" } },
				404,
			);
		}
		const path = url.searchParams.get("path") ?? "";
		const listed = Object.keys(repo.files).map((file) => ({
			path: file,
			status: "modified",
			staged: false,
		}));
		switch (url.pathname) {
			case "/api/health":
				return json({ status: "ok", gitRepo: true, writesAllowed: true });
			case "/api/git/status":
				return json({ files: listed });
			case "/api/files":
				return json({ entries: [], truncated: false });
			case "/api/git/log":
				return json({ commits: [] });
			case "/api/git/stage": {
				const body = JSON.parse(String(init?.body));
				server.stages.push({ repo: name, path: body.path });
				return json({ files: [] });
			}
			case "/api/git/open": {
				const content = repo.files[path] ?? "";
				const answer: Record<string, unknown> = {
					file: { content, mtimeMs: repo.mtimeMs ?? 1 },
					index: { content: "" },
					head: { content: "" },
					unstagedDiff: { diff: "", exact: true },
					stagedDiff: { diff: "", exact: true },
				};
				const parts = (url.searchParams.get("parts") ?? "").split(",");
				return json(
					Object.fromEntries(
						Object.entries(answer).filter(([part]) => parts.includes(part)),
					),
				);
			}
			default:
				return json({});
		}
	}) as typeof fetch;
	return server;
}

function Probe() {
	const { pathname, search } = useLocation();
	const { repoName } = useSession();
	return (
		<>
			<div data-testid="url">{`${pathname}${search}`}</div>
			<div data-testid="active">{repoName ?? "none"}</div>
		</>
	);
}

function renderApp(
	initialEntries: (
		| string
		| { pathname: string; search?: string; state?: unknown }
	)[] = ["/files"],
) {
	return render(
		<MemoryRouter initialEntries={initialEntries}>
			<ErrorBannerProvider>
				<SessionProvider>
					<SessionShell />
					<Probe />
				</SessionProvider>
			</ErrorBannerProvider>
		</MemoryRouter>,
	);
}

function open(repos: string[], active: string | null) {
	globalThis.localStorage.setItem("rift:open-repos", JSON.stringify(repos));
	if (active !== null) {
		globalThis.localStorage.setItem("rift:selected-repo", active);
	}
}

function strip() {
	return screen.getByRole("navigation", { name: "Open repositories" });
}

function tabButton(name: string) {
	return within(strip()).getByRole("button", { name });
}

function activeTabs(container: HTMLElement) {
	return [...container.querySelectorAll(".repo-tab:not(.repo-tab--inactive)")];
}

function shownFile(container: HTMLElement) {
	return activeTabs(container)[0]?.querySelector(".text-file-editor-name-file")
		?.textContent;
}

function storedLocations() {
	return JSON.parse(
		globalThis.localStorage.getItem("rift:tab-locations") ?? "{}",
	) as Record<string, { pathname: string; search: string; hash: string }>;
}

const FILE = (name: string) => ({
	pathname: "/files",
	search: `?path=${name}&staged=false`,
	hash: "",
});
const LIST = { pathname: "/files", search: "", hash: "" };

function storeLocations(locations: Record<string, unknown>) {
	globalThis.localStorage.setItem(
		"rift:tab-locations",
		JSON.stringify(locations),
	);
}

// Waits until the screen shows the place named: a repo at a URL, or `dashboard`.
async function shows(repo: string | null, url: string) {
	await waitFor(() => {
		expect(screen.getByTestId("active").textContent).toBe(repo ?? "none");
		expect(screen.getByTestId("url").textContent).toBe(url);
	});
}

const FILE_ONE = "/files?path=one.md&staged=false";
const FILE_TWO = "/files?path=two.md&staged=false";

describe("the open repos", () => {
	test("a selected repo with no list opens as the only tab", async () => {
		fakeServer();
		globalThis.localStorage.setItem("rift:selected-repo", "root/one");
		renderApp();
		expect(tabButton("one")).not.toBeNull();
		expect(screen.getByTestId("active").textContent).toBe("root/one");
		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:open-repos")).toBe(
				JSON.stringify(["root/one"]),
			);
		});
	});

	test("a selected repo missing from the list joins it, and stored tabs stay", async () => {
		fakeServer();
		open(["root/two"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:open-repos")).toBe(
				JSON.stringify(["root/two", "root/one"]),
			);
		});
		expect(tabButton("two").getAttribute("aria-current")).toBeNull();
		expect(tabButton("one").getAttribute("aria-current")).toBe("page");
	});

	test("the strip names each repo without its root, and marks the active one", () => {
		render(
			<RepoStrip
				repos={["root/one", "root/two"]}
				active="root/one"
				onSwitch={() => {}}
				onClose={() => {}}
				onAdd={() => {}}
			/>,
		);
		expect(tabButton("one").getAttribute("title")).toBe("root/one");
		expect(tabButton("one").getAttribute("aria-current")).toBe("page");
		expect(tabButton("two").getAttribute("aria-current")).toBeNull();
		expect(tabButton("Close root/one")).not.toBeNull();
		expect(tabButton("Open another repository")).not.toBeNull();
	});

	test("a launch reads nothing for a repo it isn't showing", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(server.readsOf("root/one").length).toBeGreaterThan(0);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(server.readsOf("root/two")).toEqual([]);
	});
});

describe("switching tabs", () => {
	test("keeps each tab built, on its own file, with no second load of it", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		const firstEditor = container.querySelector(".text-file-editor");

		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});
		expect(screen.getByTestId("url").textContent).toBe("/files");
		expect(screen.getByTestId("active").textContent).toBe("root/two");
		await waitFor(() => {
			expect(activeTabs(container)[0]?.textContent).toContain("Files");
		});
		// The first tab's editor is still in the page, hidden.
		expect(firstEditor?.isConnected).toBe(true);
		expect(firstEditor?.closest(".repo-tab--inactive")).not.toBeNull();
		expect(firstEditor?.closest(".repo-tab")?.hasAttribute("inert")).toBe(true);
		const opens = server.requests.filter((request) =>
			request.startsWith("/api/git/open"),
		).length;

		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(screen.getByTestId("url").textContent).toBe(
				"/files?path=one.md&staged=false",
			);
			expect(shownFile(container)).toBe("one.md");
		});
		// The same editor, shown again, not one built afresh.
		expect(container.querySelector(".text-file-editor")).toBe(firstEditor);
		expect(firstEditor?.closest(".repo-tab--inactive")).toBeNull();
		// It reads again behind what it shows, once.
		await waitFor(() => {
			expect(
				server.requests.filter((request) => request.startsWith("/api/git/open"))
					.length,
			).toBe(opens + 1);
		});
	});

	test("a stage in each tab reaches its own repo", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp();
		await waitFor(() => {
			expect(
				activeTabs(container)[0]?.querySelector(".changes-file-action"),
			).not.toBeNull();
		});
		await waitFor(() => {
			expect(
				activeTabs(container)[0]
					?.querySelector(".changes-file-action")
					?.hasAttribute("disabled"),
			).toBe(false);
		});
		fireEvent.click(
			activeTabs(container)[0].querySelector(
				".changes-file-action",
			) as HTMLElement,
		);
		await waitFor(() => {
			expect(server.stages).toEqual([{ repo: "root/one", path: "one.md" }]);
		});

		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(
				activeTabs(container)[0]
					?.querySelector(".changes-file-action")
					?.hasAttribute("disabled"),
			).toBe(false);
		});
		fireEvent.click(
			activeTabs(container)[0].querySelector(
				".changes-file-action",
			) as HTMLElement,
		);
		await waitFor(() => {
			expect(server.stages).toEqual([
				{ repo: "root/one", path: "one.md" },
				{ repo: "root/two", path: "two.md" },
			]);
		});
	});

	test("coming back takes the file as changed outside, in place", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toContain(
				"one",
			);
		});
		const editor = container.querySelector(".cm-editor");
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});

		server.repos["root/one"].files["one.md"] = "changed outside\n";
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toContain(
				"changed outside",
			);
		});
		expect(container.querySelector(".cm-editor")).toBe(editor);
	});

	test("coming back takes a file replaced with an older one", async () => {
		const server = fakeServer();
		server.repos["root/one"].mtimeMs = 500;
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toContain(
				"one",
			);
		});
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});

		server.repos["root/one"].files["one.md"] = "restored\n";
		server.repos["root/one"].mtimeMs = 100;
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toContain(
				"restored",
			);
		});
	});

	test("coming back leaves unsaved edits alone, whatever changed outside", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toContain(
				"one",
			);
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		await act(async () => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});

		server.repos["root/one"].files["one.md"] = "changed outside\n";
		const opens = server.requests.filter((request) =>
			request.startsWith("/api/git/open"),
		).length;
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(view?.state.doc.toString()).toBe("edited one\n");
		// Only the status is read for it.
		expect(
			server.requests.filter((request) => request.startsWith("/api/git/open"))
				.length,
		).toBe(opens);
	});

	test("an inactive tab does not poll", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp();
		await waitFor(() => {
			expect(activeTabs(container)[0]?.textContent).toContain("one.md");
		});
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(server.readsOf("root/two").length).toBeGreaterThan(0);
		});
		const reads = server.readsOf("root/one").length;
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(server.readsOf("root/one").length).toBe(reads);
	});
});

describe("an inactive tab's navigation", () => {
	// A stage of the whole file leaves the file once it is answered, which
	// here comes after the tab has gone.
	test("moves only that tab, leaving the URL and the history alone", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		let answerStage: (() => void) | undefined;
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/api/git/stage")) {
				return new Promise<Response>((resolve) => {
					answerStage = () => resolve(json({ files: [] }));
				});
			}
			return respond(input, init);
		}) as typeof fetch;

		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await waitFor(() => {
			expect(answerStage).toBeDefined();
		});

		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
			expect(screen.getByTestId("url").textContent).toBe("/files");
		});

		await act(async () => {
			answerStage?.();
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		await waitFor(() => {
			expect(storedLocations()["root/one"]).toEqual({
				pathname: "/files",
				search: "",
				hash: "",
			});
		});
		// The URL still shows the other tab, untouched.
		expect(screen.getByTestId("url").textContent).toBe("/files");
		expect(screen.getByTestId("active").textContent).toBe("root/two");
		expect(server.stages).toEqual([]);
	});
});

describe("the dashboard", () => {
	test("+ goes to the dashboard, with the tabs still open and none active", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		const { container } = renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		fireEvent.click(tabButton("Open another repository"));
		await screen.findByRole("button", {
			name: "Open repository root/two",
		});
		expect(screen.getByTestId("url").textContent).toBe("/");
		expect(tabButton("one").getAttribute("aria-current")).toBeNull();
		expect(activeTabs(container)).toEqual([]);
		// The tab stays built, under the dashboard.
		expect(container.querySelector(".repo-tab--inactive")).not.toBeNull();
		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:selected-repo")).toBeNull();
		});
		expect(globalThis.localStorage.getItem("rift:open-repos")).toBe(
			JSON.stringify(["root/one"]),
		);
	});

	test("the bar's Home does the same", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		renderApp();
		fireEvent.click(await screen.findByTitle("Back to dashboard"));
		await screen.findByRole("heading", { name: "Repositories" });
		expect(tabButton("one")).not.toBeNull();
	});

	test("picking a repo already open goes to its tab where it was", async () => {
		const server = fakeServer();
		open(["root/one"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		const editor = container.querySelector(".text-file-editor");
		fireEvent.click(tabButton("Open another repository"));
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Open repository root/one",
			}),
		);
		await waitFor(() => {
			expect(screen.getByTestId("url").textContent).toBe(
				"/files?path=one.md&staged=false",
			);
		});
		expect(container.querySelector(".text-file-editor")).toBe(editor);
		expect(server.stages).toEqual([]);
	});

	test("picking a new repo opens a tab on its Files", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		fireEvent.click(tabButton("Open another repository"));
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Open repository root/two",
			}),
		);
		await waitFor(() => {
			expect(screen.getByTestId("url").textContent).toBe("/files");
			expect(screen.getByTestId("active").textContent).toBe("root/two");
			expect(tabButton("two").getAttribute("aria-current")).toBe("page");
		});
		expect(tabButton("one")).not.toBeNull();
	});
});

describe("closing tabs", () => {
	test("closing the active tab activates its neighbour", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		fireEvent.click(tabButton("Close root/one"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
			expect(tabButton("two").getAttribute("aria-current")).toBe("page");
		});
		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:open-repos")).toBe(
				JSON.stringify(["root/two"]),
			);
			expect(storedLocations()["root/one"]).toBeUndefined();
		});
	});

	test("closing another tab leaves the one on screen alone", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		fireEvent.click(tabButton("Close root/two"));
		await waitFor(() => {
			expect(within(strip()).queryByRole("button", { name: "two" })).toBeNull();
		});
		expect(screen.getByTestId("active").textContent).toBe("root/one");
	});

	test("closing the last tab goes to the dashboard, whose strip keeps its place with + greyed out", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		fireEvent.click(tabButton("Close root/one"));
		await screen.findByRole("heading", { name: "Repositories" });
		expect(strip().querySelectorAll(".repo-strip-tab").length).toBe(0);
		const add = tabButton("Open another repository");
		expect(add.getAttribute("aria-disabled")).toBe("true");
		// A tap of it leads nowhere.
		fireEvent.click(add);
		expect(screen.getByTestId("url").textContent).toBe("/");
	});

	test("a first launch shows the strip, with + alone, greyed out", async () => {
		fakeServer();
		renderApp(["/"]);
		await screen.findByRole("heading", { name: "Repositories" });
		expect(strip().querySelectorAll(".repo-strip-tab").length).toBe(0);
		expect(
			tabButton("Open another repository").getAttribute("aria-disabled"),
		).toBe("true");
	});

	test("a double tap on x closes one tab", async () => {
		fakeServer({
			...structuredClone(REPOS),
			"root/three": { files: { "three.md": "three\n" } },
		});
		open(["root/one", "root/two", "root/three"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		const close = tabButton("Close root/one");
		fireEvent.click(close);
		// The next tab's x has slid under the finger.
		fireEvent.click(tabButton("Close root/two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});
		expect(within(strip()).queryByRole("button", { name: "one" })).toBeNull();
		expect(tabButton("two")).not.toBeNull();
		expect(tabButton("three")).not.toBeNull();
		// A later tap is a tap of its own.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 420));
		});
		fireEvent.click(tabButton("Close root/two"));
		await waitFor(() => {
			expect(within(strip()).queryByRole("button", { name: "two" })).toBeNull();
		});
	});

	test("a repo the server no longer knows closes only its own tab", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		renderApp();
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		delete server.repos["root/one"];
		fireEvent.click(screen.getByRole("link", { name: "History" }));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
			expect(within(strip()).queryByRole("button", { name: "one" })).toBeNull();
			expect(tabButton("two")).not.toBeNull();
		});
	});
});

describe("failures in a tab out of sight", () => {
	function banner() {
		return document.querySelector(".error-banner-message")?.textContent ?? null;
	}

	// Opens root/one's file, sends a whole-file stage the server holds, and
	// returns what answers it.
	async function holdStage(container: HTMLElement) {
		let answer: ((response: Response) => void) | undefined;
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/api/git/stage")) {
				return new Promise<Response>((resolve) => {
					answer = resolve;
				});
			}
			return respond(input, init);
		}) as typeof fetch;
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await waitFor(() => {
			expect(answer).toBeDefined();
		});
		return (response: Response) => answer?.(response);
	}

	const refused = () =>
		json({ error: { code: "FILE_MODIFIED", message: "modified" } }, 409);

	test("a write's failure names its repo", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		const answer = await holdStage(container);
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});
		await act(async () => {
			answer(refused());
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(banner()).toBe(
			"root/one: The file changed since it was loaded. Reload before staging.",
		);
	});

	test("a write's failure on screen says only what went wrong", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		const answer = await holdStage(container);
		await act(async () => {
			answer(refused());
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(banner()).toBe(
			"The file changed since it was loaded. Reload before staging.",
		);
	});

	test("a folder's failed read says nothing", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		let answer: ((response: Response) => void) | undefined;
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/files?") && url.includes("root%2Fone")) {
				return new Promise<Response>((resolve) => {
					answer = resolve;
				});
			}
			return respond(input, init);
		}) as typeof fetch;
		renderApp();
		await waitFor(() => {
			expect(answer).toBeDefined();
		});
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(server.readsOf("root/two").length).toBeGreaterThan(0);
		});
		await act(async () => {
			answer?.(json({ error: { code: "E", message: "no folder" } }, 500));
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(banner()).toBeNull();
	});
});

describe("rereading on coming back", () => {
	// Answers the requests matching from a list of promises the test settles.
	function holdRequests(match: (url: string) => boolean) {
		const held: ((response: Response | Error) => void)[] = [];
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (match(String(input))) {
				return new Promise<Response>((resolve, reject) => {
					held.push((answer) =>
						answer instanceof Error ? reject(answer) : resolve(answer),
					);
				});
			}
			return respond(input, init);
		}) as typeof fetch;
		return held;
	}

	async function away(tab: string) {
		fireEvent.click(tabButton(tab));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe(`root/${tab}`);
		});
	}

	async function settle() {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
	}

	function doc(container: HTMLElement) {
		return activeTabs(container)[0]?.querySelector(".cm-content")?.textContent;
	}

	// A directory without git: its file is read alone, with its time.
	function plainServer() {
		const server = fakeServer();
		const respond = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = String(input);
			if (url.includes("root%2Fone")) {
				if (url.includes("/api/health")) {
					return json({ status: "ok", gitRepo: false, writesAllowed: true });
				}
				if (url.includes("/api/git/status")) {
					return json({ error: { code: "NOT_GIT_REPO", message: "no" } }, 400);
				}
				if (url.includes("/api/files/content")) {
					if (init?.method === "PUT") return json({ mtimeMs: 5 });
					return plainFile("first\n", 1);
				}
			}
			return respond(input, init);
		}) as typeof fetch;
		return server;
	}

	function plainFile(text: string, mtimeMs: number) {
		return new Response(text, {
			headers: { "x-file-mtime-ms": String(mtimeMs) },
		});
	}

	async function openPlain(container: HTMLElement) {
		await waitFor(() => {
			expect(doc(container)).toContain("first");
		});
	}

	test("a directory without git takes the file as read, in place", async () => {
		plainServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md"]);
		await openPlain(container);
		await away("two");
		const held = holdRequests((url) => url.includes("/api/files/content"));
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(1);
		});
		await act(async () => {
			held[0](plainFile("outside\n", 2));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(doc(container)).toContain("outside");
	});

	test("a directory without git takes a file replaced with an older one", async () => {
		plainServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md"]);
		await openPlain(container);
		await away("two");
		const held = holdRequests((url) => url.includes("/api/files/content"));
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(1);
		});
		await act(async () => {
			held[0](plainFile("restored\n", 0.5));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(doc(container)).toContain("restored");
	});

	test("a directory without git drops a read a newer one has overtaken", async () => {
		plainServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md"]);
		await openPlain(container);
		await away("two");
		const held = holdRequests((url) => url.includes("/api/files/content"));
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(1);
		});
		await away("two");
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(2);
		});
		await act(async () => {
			held[1](plainFile("newer\n", 3));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(doc(container)).toContain("newer");
		await act(async () => {
			held[0](plainFile("stale\n", 2));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(doc(container)).toContain("newer");
	});

	test("a directory without git drops a read a save has overtaken", async () => {
		plainServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md"]);
		await openPlain(container);
		await away("two");
		const held = holdRequests((url) => url.includes("/api/files/content"));
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(1);
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			activeTabs(container)[0].querySelector(".cm-editor") as HTMLElement,
		);
		await act(async () => {
			view?.dispatch({ changes: { from: 0, insert: "saved " } });
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		const save = await screen.findByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(save.getAttribute("aria-disabled")).not.toBe("true");
		});
		fireEvent.click(save);
		// The save answers, leaving the file newer than the read still out.
		await waitFor(() => {
			expect(held.length).toBe(2);
		});
		await act(async () => {
			held[1](json({ mtimeMs: 5 }));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		await act(async () => {
			held[0](plainFile("stale\n", 9));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(view?.state.doc.toString()).toBe("saved first\n");
	});

	test("a directory without git stops its read when the file closes", async () => {
		plainServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md"]);
		await openPlain(container);
		await away("two");
		const held = holdRequests((url) => url.includes("/api/files/content"));
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(held.length).toBe(1);
		});
		fireEvent.click(
			await screen.findByRole("button", { name: "Back to file tree" }),
		);
		await settle();
		// The read's answer lands on nothing, and the file opened again reads
		// for itself.
		await act(async () => {
			held[0](plainFile("stale\n", 2));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(activeTabs(container)[0].querySelector(".cm-content")).toBeNull();
	});

	test("Try again after no answer on coming back reads the file too", async () => {
		const server = fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(doc(container)).toContain("one");
		});
		await away("two");
		server.repos["root/one"].files["one.md"] = "outside\n";
		const respond = globalThis.fetch;
		let down = true;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (down && String(input).includes("/api/git/status")) {
				return Promise.reject(new TypeError("Failed to fetch"));
			}
			return respond(input, init);
		}) as typeof fetch;
		fireEvent.click(tabButton("one"));
		const retry = await screen.findByRole("button", { name: "Try again" });
		expect(doc(container)).not.toContain("outside");
		down = false;
		fireEvent.click(retry);
		await waitFor(() => {
			expect(doc(container)).toContain("outside");
		});
	});

	test("a return that fails after taking over a stage's reread leaves nothing greyed", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp(["/files?path=one.md&staged=false"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		const respond = globalThis.fetch;
		// A stage with no answer starts a reread, whose status the server holds.
		let statusHeld = false;
		let badStatus = false;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/git/stage")) {
				statusHeld = true;
				return Promise.reject(new TypeError("Failed to fetch"));
			}
			if (url.includes("/api/git/status") && url.includes("root%2Fone")) {
				if (badStatus) return Promise.resolve(new Response("not json"));
				if (statusHeld) return new Promise<Response>(() => {});
			}
			return respond(input, init);
		}) as typeof fetch;
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await waitFor(() => {
			expect(statusHeld).toBe(true);
		});
		await settle();
		await away("two");
		badStatus = true;
		fireEvent.click(tabButton("one"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/one");
		});
		await settle();
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const again = await screen.findByRole("menuitem", { name: "Stage file" });
		await waitFor(() => {
			expect(again.getAttribute("aria-disabled")).toBe("false");
		});
	});
});

describe("storage that fails", () => {
	test("a navigation doesn't throw when storage is full", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp();
		await waitFor(() => {
			expect(activeTabs(container)[0]?.textContent).toContain("one.md");
		});
		const realStorage = globalThis.localStorage;
		const full = new Proxy(realStorage, {
			get(target, key) {
				if (key === "setItem") {
					return () => {
						throw new DOMException("full", "QuotaExceededError");
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(window, "localStorage", {
			value: full,
			configurable: true,
		});
		try {
			fireEvent.click(tabButton("two"));
			await waitFor(() => {
				expect(screen.getByTestId("active").textContent).toBe("root/two");
				expect(activeTabs(container)[0]?.textContent).toContain("two.md");
			});
			fireEvent.click(tabButton("Open another repository"));
			await screen.findByRole("heading", { name: "Repositories" });
		} finally {
			Object.defineProperty(window, "localStorage", {
				value: realStorage,
				configurable: true,
			});
		}
	});
});

describe("corrupt storage", () => {
	test("a location that isn't a path under the app is dropped", async () => {
		for (const pathname of ["/", "//example.com/x", "files", 3]) {
			fakeServer();
			open(["root/one"], "root/one");
			storeLocations({ "root/one": { pathname, search: "", hash: "" } });
			renderApp(["/"]);
			await waitFor(() => {
				expect(screen.getByTestId("url").textContent).toBe("/files");
			});
			cleanup();
			globalThis.localStorage.clear();
		}
	});

	test("an empty name among the open repos is dropped", async () => {
		fakeServer();
		open(["", "root/one", ""], "root/one");
		const { container } = renderApp();
		expect(container.querySelectorAll(".repo-strip-tab").length).toBe(1);
		await waitFor(() => {
			expect(globalThis.localStorage.getItem("rift:open-repos")).toBe(
				JSON.stringify(["root/one"]),
			);
		});
	});
});

describe("the strip's names", () => {
	test("repos of the same name in different roots show their whole names", () => {
		render(
			<RepoStrip
				repos={["work/docs", "home/docs", "home/notes"]}
				active="work/docs"
				onSwitch={() => {}}
				onClose={() => {}}
				onAdd={() => {}}
			/>,
		);
		expect(tabButton("work/docs")).not.toBeNull();
		expect(tabButton("home/docs")).not.toBeNull();
		expect(tabButton("notes")).not.toBeNull();
	});
});

describe("Back", () => {
	// Both tabs with a file open, from the dashboard, with root/two showing.
	async function bothOpen() {
		open(["root/one", "root/two"], "root/one");
		storeLocations({
			"root/one": FILE("one.md"),
			"root/two": FILE("two.md"),
		});
		const view = renderApp(["/"]);
		await shows("root/one", FILE_ONE);
		fireEvent.click(tabButton("two"));
		await shows("root/two", FILE_TWO);
		return view;
	}

	test("stays in the tab, however the tabs were toggled", async () => {
		fakeServer();
		await bothOpen();
		for (const tab of ["one", "two", "one", "two"]) {
			fireEvent.click(tabButton(tab));
		}
		await shows("root/two", FILE_TWO);
		expect(pressBack()).toBe(true);
		await shows("root/two", "/files");
		expect(pressBack()).toBe(true);
		await shows(null, "/");
		expect(pressBack()).toBe(false);
		// The other tab was never touched.
		expect(storedLocations()["root/one"]).toEqual(FILE("one.md"));
	});

	test("never changes the history's one entry into more", async () => {
		fakeServer();
		const pushes: string[] = [];
		const realPush = window.history.pushState;
		window.history.pushState = (...args) => {
			pushes.push(String(args[2]));
			realPush.apply(window.history, args);
		};
		try {
			await bothOpen();
			fireEvent.click(tabButton("one"));
			pressBack();
			await shows("root/one", "/files");
		} finally {
			window.history.pushState = realPush;
		}
		expect(pushes).toEqual([]);
	});

	test("a walk to History stays in that tab through a switch", async () => {
		fakeServer();
		const { container } = await bothOpen();
		pressBack();
		await shows("root/two", "/files");
		fireEvent.click(
			within(activeTabs(container)[0] as HTMLElement).getByRole("link", {
				name: "History",
			}),
		);
		await shows("root/two", "/history");
		fireEvent.click(tabButton("one"));
		await shows("root/one", FILE_ONE);
		fireEvent.click(tabButton("two"));
		await shows("root/two", "/history");
		pressBack();
		await shows("root/two", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("from a dashboard reached by + returns to the tab, at its place", async () => {
		fakeServer();
		await bothOpen();
		fireEvent.click(tabButton("Open another repository"));
		await shows(null, "/");
		expect(pressBack()).toBe(true);
		await shows("root/two", FILE_TWO);
		pressBack();
		pressBack();
		await shows(null, "/");
		expect(pressBack()).toBe(false);
	});

	test("after closing a tab doesn't open it again", async () => {
		fakeServer();
		await bothOpen();
		fireEvent.click(tabButton("Close root/two"));
		await shows("root/one", FILE_ONE);
		pressBack();
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
		expect(pressBack()).toBe(false);
		expect(within(strip()).queryByRole("button", { name: "two" })).toBeNull();
	});

	test("from + after closing the tab it would return to leaves the app", async () => {
		fakeServer();
		await bothOpen();
		fireEvent.click(tabButton("Open another repository"));
		await shows(null, "/");
		fireEvent.click(tabButton("Close root/two"));
		await waitFor(() => {
			expect(within(strip()).queryByRole("button", { name: "two" })).toBeNull();
		});
		expect(pressBack()).toBe(false);
	});

	test("after a relaunch walks down, with no gesture ever made", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		storeLocations({ "root/one": FILE("one.md") });
		const { container } = renderApp(["/"]);
		await shows("root/one", FILE_ONE);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		pressBack();
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
		expect(pressBack()).toBe(false);
	});

	test("after the bar's arrow makes no dead press", async () => {
		fakeServer();
		const { container } = await bothOpen();
		await waitFor(() => {
			expect(shownFile(container)).toBe("two.md");
		});
		fireEvent.click(
			within(activeTabs(container)[0] as HTMLElement).getByRole("button", {
				name: "Back to file list",
			}),
		);
		await shows("root/two", "/files");
		expect(storedLocations()["root/two"]).toEqual(LIST);
		pressBack();
		await shows(null, "/");
	});

	test("after a whole-file stage left the file makes no dead press", async () => {
		fakeServer();
		const { container } = await bothOpen();
		await waitFor(() => {
			expect(shownFile(container)).toBe("two.md");
		});
		fireEvent.click(
			within(activeTabs(container)[0] as HTMLElement).getByRole("button", {
				name: "More actions",
			}),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await shows("root/two", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("goes by the tab on screen whatever a hidden tab's navigation does", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		storeLocations({
			"root/one": FILE("one.md"),
			"root/two": FILE("two.md"),
		});
		let answerStage: ((response: Response) => void) | undefined;
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/api/git/stage")) {
				return new Promise<Response>((resolve) => {
					answerStage = resolve;
				});
			}
			return respond(input, init);
		}) as typeof fetch;
		const { container } = renderApp(["/"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await waitFor(() => {
			expect(answerStage).toBeDefined();
		});
		fireEvent.click(tabButton("two"));
		await shows("root/two", FILE_TWO);

		await act(async () => {
			answerStage?.(json({ files: [] }));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		// The hidden tab left its file, and the URL and what Back does stay
		// the tab on screen's.
		await waitFor(() => {
			expect(storedLocations()["root/one"]).toEqual(LIST);
		});
		await shows("root/two", FILE_TWO);
		pressBack();
		await shows("root/two", "/files");
		pressBack();
		await shows(null, "/");
		// The hidden tab's own Back has one level left.
		fireEvent.click(tabButton("one"));
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("two gestures at once each take a level", async () => {
		fakeServer();
		await bothOpen();
		// Each finds the watcher the last armed before its handling ended.
		act(() => {
			for (let press = 0; press < 2; press++) {
				const watcher = FakeCloseWatcher.armed.at(-1);
				watcher?.destroy();
				watcher?.onclose?.(new Event("close"));
			}
		});
		await shows(null, "/");
		expect(pressBack()).toBe(false);
	});

	test("isn't taken on a desktop, where a watcher would hear Esc", async () => {
		setUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/156.0");
		fakeServer();
		await bothOpen();
		expect(FakeCloseWatcher.armed).toEqual([]);
	});

	test("isn't taken in a browser with no CloseWatcher", async () => {
		delete windowGlobals.CloseWatcher;
		fakeServer();
		await bothOpen();
		await shows("root/two", FILE_TWO);
	});
});

describe("launching", () => {
	test("a launch at the start URL returns to the active tab and its file", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		storeLocations({
			"root/one": FILE("one.md"),
			"root/two": FILE("two.md"),
		});
		const { container } = renderApp(["/"]);
		await shows("root/one", FILE_ONE);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		// The other tab goes to its own file as it is first shown.
		fireEvent.click(tabButton("two"));
		await shows("root/two", FILE_TWO);
		await waitFor(() => {
			expect(shownFile(container)).toBe("two.md");
		});
	});

	test("a launch from the dashboard stays there, with its tabs open", async () => {
		fakeServer();
		open(["root/one"], null);
		renderApp(["/"]);
		await screen.findByRole("heading", { name: "Repositories" });
		expect(tabButton("one").getAttribute("aria-current")).toBeNull();
		expect(screen.getByTestId("url").textContent).toBe("/");
		expect(pressBack()).toBe(false);
	});

	test("a reload at where the tab is changes nothing", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		storeLocations({ "root/one": FILE("one.md") });
		renderApp([FILE_ONE]);
		await shows("root/one", FILE_ONE);
		pressBack();
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("a URL left by an older version joins the active tab, above its list", async () => {
		fakeServer();
		// With a tag naming another repo, which decides nothing.
		open(["root/one", "root/two"], "root/one");
		const { container } = renderApp([
			{
				pathname: "/files",
				search: "?path=one.md&staged=false",
				state: { riftRepo: "root/two" },
			},
		]);
		await shows("root/one", FILE_ONE);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		pressBack();
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("an old changes URL lands on the file, one level above the list", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		renderApp(["/changes?path=one.md&staged=false"]);
		await shows("root/one", FILE_ONE);
		pressBack();
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("an old changes URL with no file is a level of one", async () => {
		fakeServer();
		open(["root/one"], "root/one");
		renderApp(["/changes"]);
		await shows("root/one", "/files");
		pressBack();
		await shows(null, "/");
	});

	test("a URL with no repo to show it goes to the dashboard", async () => {
		fakeServer();
		renderApp([FILE_ONE]);
		await shows(null, "/");
	});

	test("an entry popped under the app decides nothing", async () => {
		fakeServer();
		open(["root/one", "root/two"], "root/one");
		storeLocations({ "root/one": FILE("one.md") });
		const entries = [FILE_TWO, FILE_ONE];
		let goBack: (() => void) | undefined;
		function Pop() {
			const navigate = useNavigate();
			goBack = () => navigate(-1);
			return null;
		}
		render(
			<MemoryRouter initialEntries={entries} initialIndex={1}>
				<ErrorBannerProvider>
					<SessionProvider>
						<SessionShell />
						<Probe />
						<Pop />
					</SessionProvider>
				</ErrorBannerProvider>
			</MemoryRouter>,
		);
		await shows("root/one", FILE_ONE);
		act(() => goBack?.());
		await shows("root/one", FILE_ONE);
	});
});

describe("what's on top of a file", () => {
	async function fileOpen() {
		open(["root/one", "root/two"], "root/one");
		storeLocations({ "root/one": FILE("one.md") });
		const view = renderApp(["/"]);
		await waitFor(() => {
			expect(shownFile(view.container)).toBe("one.md");
		});
		return view;
	}

	async function edit(container: HTMLElement) {
		await waitFor(() => {
			expect(
				activeTabs(container)[0].querySelector(".cm-editor") === null,
			).toBe(false);
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			activeTabs(container)[0].querySelector(".cm-editor") as HTMLElement,
		);
		await act(async () => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		return view;
	}

	const prompt = () => document.querySelector(".changes-discard-confirm");

	test("Back closes the ⋮ menu and stays on the file", async () => {
		fakeServer();
		const { container } = await fileOpen();
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		await screen.findByRole("menu");
		expect(pressBack()).toBe(true);
		expect(screen.queryByRole("menu")).toBeNull();
		await shows("root/one", FILE_ONE);
		expect(shownFile(container)).toBe("one.md");
		pressBack();
		await shows("root/one", "/files");
	});

	test("Back answers Keep editing and stays on the file", async () => {
		fakeServer();
		const { container } = await fileOpen();
		const view = await edit(container);
		fireEvent.click(
			within(activeTabs(container)[0] as HTMLElement).getByRole("button", {
				name: "Back to file list",
			}),
		);
		expect(prompt()).not.toBeNull();
		expect(pressBack()).toBe(true);
		expect(prompt()).toBeNull();
		await shows("root/one", FILE_ONE);
		expect(view?.state.doc.toString()).toContain("edited");
	});

	test("Back leaves unsaved edits a draft keeps", async () => {
		fakeServer();
		const { container } = await fileOpen();
		await edit(container);
		expect(pressBack()).toBe(true);
		await shows("root/one", "/files");
		expect(prompt()).toBeNull();
	});

	test("Back asks before losing edits that no draft could keep", async () => {
		fakeServer();
		const { container } = await fileOpen();
		const real = globalThis.localStorage;
		const full = new Proxy(real, {
			get(target, key) {
				if (key === "setItem") {
					return () => {
						throw new DOMException("full", "QuotaExceededError");
					};
				}
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(window, "localStorage", {
			value: full,
			configurable: true,
		});
		try {
			const view = await edit(container);
			// A draft's write waits for a pause in the typing.
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 600));
			});
			expect(screen.queryByText(/couldn't keep a copy/)).not.toBeNull();
			expect(pressBack()).toBe(true);
			expect(prompt()).not.toBeNull();
			await shows("root/one", FILE_ONE);
			// And then answers Keep editing, like any time it shows.
			expect(pressBack()).toBe(true);
			expect(prompt()).toBeNull();
			expect(view?.state.doc.toString()).toContain("edited");
		} finally {
			Object.defineProperty(window, "localStorage", {
				value: real,
				configurable: true,
			});
		}
	});

	test("a hidden tab's page can't take Back", async () => {
		fakeServer();
		const { container } = await fileOpen();
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		await screen.findByRole("menu");
		fireEvent.click(tabButton("two"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
			expect(activeTabs(container)[0]?.textContent).toContain("two.md");
		});
		pressBack();
		await shows(null, "/");
	});
});

describe("a closed tab's late answer", () => {
	test("leaves the repo's new tab where it is", async () => {
		fakeServer({
			"root/one": { files: { "one.md": "one\n", "other.md": "other\n" } },
			"root/two": { files: { "two.md": "two\n" } },
		});
		open(["root/one", "root/two"], "root/one");
		storeLocations({ "root/one": FILE("one.md") });
		let answerStage: ((response: Response) => void) | undefined;
		const respond = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/api/git/stage")) {
				return new Promise<Response>((resolve) => {
					answerStage = resolve;
				});
			}
			return respond(input, init);
		}) as typeof fetch;
		const { container } = renderApp(["/"]);
		await waitFor(() => {
			expect(shownFile(container)).toBe("one.md");
		});
		fireEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const stageFile = await screen.findByRole("menuitem", {
			name: "Stage file",
		});
		await waitFor(() => {
			expect(stageFile.getAttribute("aria-disabled")).toBe("false");
		});
		fireEvent.click(stageFile);
		await waitFor(() => {
			expect(answerStage).toBeDefined();
		});

		fireEvent.click(tabButton("Close root/one"));
		await waitFor(() => {
			expect(screen.getByTestId("active").textContent).toBe("root/two");
		});
		fireEvent.click(tabButton("Open another repository"));
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Open repository root/one",
			}),
		);
		await waitFor(() => {
			expect(activeTabs(container)[0]?.textContent).toContain("other.md");
		});
		const rows = [
			...activeTabs(container)[0].querySelectorAll(".changes-file-entry"),
		];
		fireEvent.click(
			rows.find((row) => row.textContent?.includes("other.md")) as Element,
		);
		await waitFor(() => {
			expect(shownFile(container)).toBe("other.md");
		});

		await act(async () => {
			answerStage?.(json({ files: [] }));
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(shownFile(container)).toBe("other.md");
		expect(screen.getByTestId("url").textContent).toBe(
			"/files?path=other.md&staged=false",
		);
	});
});

describe("the error banner", () => {
	test("starts below the strip, whose height is said once", () => {
		const css = (path: string) =>
			readFileSync(new URL(path, import.meta.url), "utf8");
		expect(css("../App.css")).toContain("--repo-strip-height: 48px;");
		const banner = css("../components/ErrorBanner.css");
		expect(banner).toContain("top: var(--repo-strip-height);");
		expect(banner).toContain("pointer-events: none;");
		expect(banner).toContain("overflow: hidden;");
		expect(css("../components/RepoStrip.css")).not.toContain("height: 48px");
	});
});
