import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { Profiler, useEffect } from "react";
import {
	MemoryRouter,
	Route,
	Routes,
	useLocation,
	useNavigate,
} from "react-router-dom";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import { SessionProvider, useSession } from "../contexts/SessionContext.tsx";
import { FilesPage } from "../pages/FilesPage.tsx";
import { answerTimings, WRITE_UNANSWERED_MESSAGE } from "../serverFetch.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
	// Unsaved edits are kept as drafts in local storage.
	globalThis.localStorage.clear();
});

// Test wrapper that selects a repository
function TestWrapper({ children }: { children: React.ReactNode }) {
	const { selectRepo } = useSession();
	useEffect(() => {
		selectRepo("test-repo");
	}, [selectRepo]);
	return <>{children}</>;
}

function RouterHarness({ children }: { children: React.ReactNode }) {
	const location = useLocation();
	const navigate = useNavigate();

	return (
		<>
			<div data-testid="location-search">{location.search}</div>
			<button type="button" onClick={() => navigate(-1)}>
				History back
			</button>
			{children}
		</>
	);
}

interface DirEntry {
	name: string;
	type: "file" | "directory";
	size: number;
}

type Listing = DirEntry[] | { entries: DirEntry[]; truncated: boolean };

// The folders the tree reads, by path, with "." for the top one. A promise
// holds a listing back until it settles.
type Folders = Record<string, Listing | Promise<Listing>>;

const file = (name: string): DirEntry => ({ name, type: "file", size: 1 });
const folder = (name: string): DirEntry => ({
	name,
	type: "directory",
	size: 0,
});

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

/**
 * Renders the page, which reads the tree's top folder whenever it renders.
 * Folder listings are answered from `folders`, and every other request goes
 * to the fetch the test has set up. `listed` gathers the folders read.
 * `onCommit` is called as each render that changes the page is committed.
 */
function renderFilesPage(
	initialEntries = ["/files"],
	props: { writesAllowed?: boolean | null } = {},
	folders: Folders = { ".": [] },
	onCommit?: () => void,
) {
	const answer = globalThis.fetch;
	const listed: string[] = [];
	globalThis.fetch = mock(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (!url.includes("/api/files?")) return answer(input, init);
			const path =
				new URL(url, "http://localhost").searchParams.get("path") ?? ".";
			listed.push(path);
			const listing = await folders[path];
			if (!listing) {
				return json(
					{ error: { code: "NOT_FOUND", message: "Directory not found" } },
					404,
				);
			}
			return json(
				Array.isArray(listing)
					? { entries: listing, truncated: false }
					: listing,
			);
		},
	) as unknown as typeof fetch;
	// Selected before the page first renders, as the app selects it before
	// opening the page, so each request is made once, for the right repo.
	globalThis.localStorage.setItem("rift:selected-repo", "test-repo");
	const page = (
		<MemoryRouter initialEntries={initialEntries}>
			<ErrorBannerProvider>
				<SessionProvider>
					<Routes>
						<Route
							path="/files"
							element={
								<RouterHarness>
									<TestWrapper>
										<FilesPage {...props} />
									</TestWrapper>
								</RouterHarness>
							}
						/>
					</Routes>
				</SessionProvider>
			</ErrorBannerProvider>
		</MemoryRouter>
	);
	const result = render(
		onCommit ? (
			<Profiler id="files-page" onRender={onCommit}>
				{page}
			</Profiler>
		) : (
			page
		),
	);
	return { ...result, listed };
}

// What the main action's place of the file on screen shows at each commit
// that changes it, or "closed" once no file is open. `record` is the
// commit callback for renderFilesPage.
function mainActionCommits() {
	const shown: string[] = [];
	const record = () => {
		const action = document.querySelector(
			".changes-editor-view:not(.changes-editor-view--hidden) .text-file-editor-action",
		);
		const text = action === null ? "closed" : (action.textContent ?? "");
		if (shown.at(-1) !== text) shown.push(text);
	};
	return { shown, record };
}

// Whether the list is on screen, with no file open over it. The list stays
// mounted behind an open file, hidden.
function listShown(container: HTMLElement) {
	return (
		container.querySelector(".changes-page:not(.changes-page--hidden)") !==
			null &&
		container.querySelector(".changes-diff-view, .file-viewer") === null
	);
}

// The names in the tree, in the order shown.
function treeNames(container: HTMLElement) {
	return [...container.querySelectorAll(".tree-entry-name")].map(
		(name) => name.textContent,
	);
}

// The path a changed file's row shows, as its name with its folder under it.
function rowPath(text: Element) {
	const name = text.querySelector(".changes-file-name")?.textContent ?? "";
	const dir = text.querySelector(".changes-file-dir")?.textContent;
	return dir ? `${dir}/${name}` : name;
}

function sectionHeaders(container: HTMLElement) {
	return [...container.querySelectorAll(".changes-section-header")].map(
		(header) => header.textContent,
	);
}

interface StatusFile {
	path: string;
	status: string;
	staged: boolean;
}

/**
 * Creates a mock fetch that returns a status response for /api/git/status
 * and optionally handles diff requests for /api/git/diff.
 */
function mockFetchForChanges(
	files: StatusFile[],
	options?: {
		notGitRepo?: boolean;
		diff?: { path: string; diff: string; truncated: boolean; exact?: boolean };
		baseContent?: { path: string; content: string; staged?: boolean };
		fileContent?: { path: string; content: string; mtimeMs?: number };
	},
) {
	globalThis.fetch = mock((input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input.toString();

		// Status endpoint
		if (url.includes("/api/git/status")) {
			if (options?.notGitRepo) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							error: {
								code: "NOT_GIT_REPO",
								message: "The working directory is not a git repository",
							},
						}),
						{
							status: 400,
							headers: { "Content-Type": "application/json" },
						},
					),
				);
			}

			return Promise.resolve(
				new Response(JSON.stringify({ files }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		}

		// Diff endpoint
		if (url.includes("/api/git/diff")) {
			if (options?.diff) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							diff: options.diff.diff,
							truncated: options.diff.truncated,
							exact: options.diff.exact,
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
				);
			}

			return Promise.resolve(
				new Response(JSON.stringify({ diff: "", truncated: false }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		}

		if (url.includes("/api/git/base-content")) {
			if (options?.baseContent) {
				return Promise.resolve(
					new Response(options.baseContent.content, {
						status: 200,
						headers: { "Content-Type": "text/plain" },
					}),
				);
			}

			return Promise.resolve(new Response("Not found", { status: 404 }));
		}

		if (url.includes("/api/files/content") && options?.fileContent) {
			return Promise.resolve(
				new Response(options.fileContent.content, {
					status: 200,
					headers: {
						"Content-Type": "text/plain",
						"x-file-mtime-ms": String(options.fileContent.mtimeMs ?? 1),
					},
				}),
			);
		}

		return Promise.resolve(new Response("Not found", { status: 404 }));
	}) as unknown as typeof fetch;
}

// The action bar of the editor on screen.
function editorBar(container: HTMLElement) {
	const bar = container.querySelector<HTMLElement>(
		".changes-editor-view:not(.changes-editor-view--hidden) .text-file-editor-bar",
	);
	if (!bar) throw new Error("no editor bar");
	return bar;
}

// Whether a control in the bar is greyed out, which the bar marks rather
// than disabling the control.
function greyed(element: Element) {
	return element.getAttribute("aria-disabled") === "true";
}

// The side of the open file named in the bar on screen, and whether the
// name is greyed out because the other side has nothing to show.
function side(container: HTMLElement) {
	const name = editorBar(container).querySelector(".text-file-editor-name");
	if (!name) throw new Error("no name in the bar");
	const shown = name.querySelector(".text-file-editor-name-side")?.firstChild
		?.textContent;
	return `${shown}${greyed(name) ? " (greyed out)" : ""}`;
}

// Switches to the file's other side, from its name in the bar.
function switchSide(container: HTMLElement) {
	fireEvent.click(
		editorBar(container).querySelector(".text-file-editor-name") as Element,
	);
}

// The Back in the bar on screen. Each side of a file has a bar of its own.
function backButton(container: HTMLElement) {
	return within(editorBar(container)).getByRole("button", {
		name: "Back to file list",
	});
}

// A bar's contents in order: each control by its label or its text, and the
// file's name by the name alone.
function barContents(bar: Element) {
	return [...bar.children].map((child) => {
		if (child.classList.contains("text-file-editor-name")) {
			return child.querySelector(".text-file-editor-name-file")?.textContent;
		}
		const control = child.classList.contains("text-file-editor-menu")
			? child.querySelector("button")
			: child;
		return control?.getAttribute("aria-label") ?? control?.textContent;
	});
}

// The bar's main action on screen.
function mainAction(container: HTMLElement) {
	const action = editorBar(container).querySelector(".text-file-editor-action");
	if (!action) throw new Error("no main action in the bar");
	return action;
}

// The item named in the menu of the bar on screen, which this opens unless
// it is open already.
function menuItem(container: HTMLElement, name: string) {
	const bar = within(editorBar(container));
	if (bar.queryByRole("menu") === null) {
		fireEvent.click(bar.getByRole("button", { name: "More actions" }));
	}
	return bar.getByRole("menuitem", { name });
}

// Waits for the item named in the menu of the bar on screen to be on offer.
async function enabledMenuItem(container: HTMLElement, name: string) {
	return await waitFor(() => {
		const item = menuItem(container, name);
		expect(greyed(item)).toBe(false);
		return item;
	});
}

// Waits for an editable buffer, with Save in the main action's place.
async function findEditableEditor(container: HTMLElement) {
	await waitFor(() => {
		expect(
			container.querySelector(".cm-content")?.getAttribute("contenteditable"),
		).toBe("true");
		expect(mainAction(container).textContent).toBe("Save");
	});
}

describe("FilesPage", () => {
	test("renders loading state initially", () => {
		globalThis.fetch = mock(
			() => new Promise(() => {}),
		) as unknown as typeof fetch;

		const { container } = renderFilesPage();
		const loading = container.querySelector(".changes-message");
		expect(loading).not.toBeNull();
		expect(loading?.textContent).toBe("Loading...");
	});

	test("renders empty state when working tree is clean", async () => {
		mockFetchForChanges([]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			const msg = container.querySelector(".changes-message");
			expect(msg).not.toBeNull();
			expect(msg?.textContent).toBe("Working tree clean");
		});
	});

	test("shows only the tree for a directory without git", async () => {
		mockFetchForChanges([], { notGitRepo: true });

		const { container } = renderFilesPage(
			["/files"],
			{},
			{
				".": [folder("src"), file("notes.txt")],
			},
		);

		await waitFor(() => {
			expect(treeNames(container)).toEqual(["src", "notes.txt"]);
		});
		expect(sectionHeaders(container)).toEqual([]);
		expect(container.querySelector(".changes-message") === null).toBe(true);
	});

	test("renders staged files under Staged section header", async () => {
		mockFetchForChanges([
			{ path: "src/app.ts", status: "modified", staged: true },
			{ path: "README.md", status: "added", staged: true },
		]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			const headers = container.querySelectorAll(".changes-section-header");
			expect(headers.length).toBeGreaterThanOrEqual(1);
			expect(headers[0]?.textContent).toContain("Staged");
		});

		const fileEntries = container.querySelectorAll(".changes-file-entry");
		expect(fileEntries.length).toBe(2);

		const pathTexts = Array.from(
			container.querySelectorAll(".changes-file-text"),
			rowPath,
		);
		expect(pathTexts).toContain("src/app.ts");
		expect(pathTexts).toContain("README.md");
	});

	test("renders unstaged files under Unstaged section header", async () => {
		mockFetchForChanges([
			{ path: "index.ts", status: "modified", staged: false },
		]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(sectionHeaders(container)).toEqual(["Unstaged1", "Unchanged"]);
		});

		const row = container.querySelector(".changes-file-text") as Element;
		expect(rowPath(row)).toBe("index.ts");
	});

	test("renders both staged and unstaged sections", async () => {
		mockFetchForChanges([
			{ path: "staged.ts", status: "added", staged: true },
			{ path: "unstaged.ts", status: "modified", staged: false },
		]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(sectionHeaders(container)).toEqual([
				"Staged1",
				"Unstaged1",
				"Unchanged",
			]);
		});
	});

	test("renders correct status badges", async () => {
		mockFetchForChanges([
			{ path: "added.ts", status: "added", staged: true },
			{ path: "modified.ts", status: "modified", staged: false },
			{ path: "deleted.ts", status: "deleted", staged: false },
			{ path: "renamed.ts", status: "renamed", staged: true },
			{ path: "untracked.ts", status: "untracked", staged: false },
		]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			const badges = container.querySelectorAll(".changes-badge");
			expect(badges.length).toBe(5);
		});

		const badges = container.querySelectorAll(".changes-badge");
		const badgeTexts = Array.from(badges).map((el) => el.textContent);
		expect(badgeTexts).toContain("A");
		expect(badgeTexts).toContain("M");
		expect(badgeTexts).toContain("D");
		expect(badgeTexts).toContain("R");
		expect(badgeTexts).toContain("U");

		// Check CSS class for colour coding
		const addedBadge = container.querySelector(".changes-badge--added");
		expect(addedBadge).not.toBeNull();
		const modifiedBadge = container.querySelector(".changes-badge--modified");
		expect(modifiedBadge).not.toBeNull();
		const deletedBadge = container.querySelector(".changes-badge--deleted");
		expect(deletedBadge).not.toBeNull();
	});

	test("opens a deleted file read-only in the editor", async () => {
		mockFetchForChanges(
			[{ path: "file.ts", status: "deleted", staged: false }],
			{
				baseContent: {
					path: "file.ts",
					content: "const gone = true;\n",
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		await act(async () => {
			fireEvent.click(
				container.querySelector(".changes-file-entry") as Element,
			);
		});

		await waitFor(() => {
			expect(container.querySelector(".changes-diff-view")).not.toBeNull();
		});

		// The deleted file's former content opens struck through, with no raw diff
		// viewer and no Save control.
		await waitFor(() => {
			expect(
				container.querySelector(".cm-changedLine--deleted"),
			).not.toBeNull();
		});
		expect(container.querySelector(".cm-content")?.textContent).toContain(
			"const gone = true;",
		);
		expect(container.querySelector(".diff-viewer")).toBeNull();
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
	});

	test("opens an untracked file in the editor with every line added", async () => {
		mockFetchForChanges(
			[{ path: "scratch.txt", status: "untracked", staged: false }],
			{
				diff: {
					path: "scratch.txt",
					diff: "@@ -0,0 +1,2 @@\n+draft line 1\n+draft line 2\n",
					truncated: false,
				},
				fileContent: {
					path: "scratch.txt",
					content: "draft line 1\ndraft line 2\n",
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		await act(async () => {
			fireEvent.click(
				container.querySelector(".changes-file-entry") as Element,
			);
		});

		await findEditableEditor(container);
		expect(screen.queryByRole("button", { name: "Show diff" })).toBeNull();

		// Its lines come from its diff against nothing, so each can be picked.
		await waitFor(() => {
			expect(
				[...container.querySelectorAll<HTMLElement>(".cm-pickTarget")].map(
					(target) => target.dataset.pickLine,
				),
			).toEqual(["1", "2"]);
		});
		expect(container.querySelectorAll(".cm-changedLine--added").length).toBe(2);
		const { calls } = (
			globalThis.fetch as unknown as { mock: { calls: [string][] } }
		).mock;
		expect(
			calls.some(
				([url]) =>
					url.includes("/api/git/diff") && url.includes("untracked=true"),
			),
		).toBe(true);
		expect(container.querySelector(".diff-viewer")).toBeNull();
	});

	test("shows the file's name, and which side of it is open", async () => {
		mockFetchForChanges(
			[{ path: "src/utils.ts", status: "modified", staged: true }],
			{
				diff: {
					path: "src/utils.ts",
					diff: "some diff",
					truncated: false,
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		fireEvent.click(container.querySelector(".changes-file-entry") as Element);

		// The bar names the file, without its folder, with the side under it.
		await waitFor(() => {
			expect(
				editorBar(container).querySelector(".text-file-editor-name-file")
					?.textContent,
			).toBe("utils.ts");
		});
		expect(side(container)).toBe("Staged (greyed out)");
	});

	test("opens editable files directly in the editor", async () => {
		mockFetchForChanges(
			[{ path: "src/utils.ts", status: "modified", staged: false }],
			{
				baseContent: {
					path: "src/utils.ts",
					content: "export const value = 0;\n",
				},
				diff: {
					path: "src/utils.ts",
					diff: "@@ -1 +1 @@\n-export const value = 0;\n+export const value = 1;\n",
					truncated: false,
				},
				fileContent: {
					path: "src/utils.ts",
					content: "export const value = 1;\n",
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(screen.getByText("utils.ts")).not.toBeNull();
		});

		await act(async () => {
			fireEvent.click(screen.getByText("utils.ts"));
		});

		await findEditableEditor(container);
		expect(screen.queryByRole("button", { name: "Show diff" }) === null).toBe(
			true,
		);
		expect(screen.queryByRole("button", { name: "Show file" }) === null).toBe(
			true,
		);

		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine--added")).not.toBeNull();
		});

		await waitFor(() => {
			const deletedLines = Array.from(
				container.querySelectorAll(".cm-deletedChunkLine"),
			).map((element) => element.textContent ?? "");
			expect(
				deletedLines.some((line) => line.includes("export const value = 0;")),
			).toBe(true);
		});
	});

	test("opens the editor with an empty base when no base version exists", async () => {
		mockFetchForChanges(
			[{ path: "src/added.ts", status: "modified", staged: false }],
			{
				diff: {
					path: "src/added.ts",
					diff: "@@ -0,0 +1 @@\n+export const value = 1;\n",
					truncated: false,
				},
				fileContent: {
					path: "src/added.ts",
					content: "export const value = 1;\n",
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(screen.getByText("added.ts")).not.toBeNull();
		});

		await act(async () => {
			fireEvent.click(screen.getByText("added.ts"));
		});

		await findEditableEditor(container);

		expect(screen.queryByRole("alert")).toBeNull();
		expect(container.querySelector(".cm-deletedChunkLine")).toBeNull();
	});

	test("shows deleted unstaged lines in the editor view", async () => {
		const deletedLine =
			"bun run tailscale && REPOS_ROOT=/path/to/repos bun run prod";
		mockFetchForChanges(
			[{ path: "README.md", status: "modified", staged: false }],
			{
				baseContent: {
					path: "README.md",
					content: `Set \`REPOS_ROOT\` explicitly for production in the same way:\n\n${deletedLine}\n\`\`\`\n`,
				},
				diff: {
					path: "README.md",
					diff: `@@ -1,3 +1,2 @@\n Set \`REPOS_ROOT\` explicitly for production in the same way:\n-\n-${deletedLine}\n \`\`\`\n`,
					truncated: false,
				},
				fileContent: {
					path: "README.md",
					content:
						"Set `REPOS_ROOT` explicitly for production in the same way:\n```\n",
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(screen.getByText("README.md")).not.toBeNull();
		});

		await act(async () => {
			fireEvent.click(screen.getByText("README.md"));
		});

		await findEditableEditor(container);

		await waitFor(() => {
			const deletedLines = Array.from(
				container.querySelectorAll(".cm-deletedChunkLine"),
			).map((element) => element.textContent ?? "");
			expect(deletedLines.some((line) => line.includes(deletedLine))).toBe(
				true,
			);
		});
	});

	test("opens staged files in the unstage editor", async () => {
		mockFetchForChanges(
			[{ path: "src/utils.ts", status: "modified", staged: true }],
			{
				baseContent: {
					path: "src/utils.ts",
					content: "export const value = 0;\n",
				},
				diff: {
					path: "src/utils.ts",
					diff: "@@ -1 +1 @@\n-export const value = 0;\n+export const value = 1;\n",
					truncated: false,
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(screen.getByText("utils.ts")).not.toBeNull();
		});

		await act(async () => {
			fireEvent.click(screen.getByText("utils.ts"));
		});

		// A staged file opens read-only against the index: the editor loads, but
		// there is no Save button.
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Show file" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Show diff" })).toBeNull();
	});

	test("back button returns to the list from a file", async () => {
		mockFetchForChanges(
			[{ path: "app.ts", status: "modified", staged: false }],
			{
				baseContent: {
					path: "app.ts",
					content: "previous\n",
				},
				diff: {
					path: "app.ts",
					diff: "diff content",
					truncated: false,
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		// Click file to go to diff view
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);

		await waitFor(() => {
			expect(container.querySelector(".changes-diff-view")).not.toBeNull();
		});

		// Click back button
		const backButton = screen.getByLabelText("Back to file list");
		fireEvent.click(backButton);

		// Should be back to the list
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
	});

	test("browser back returns to the list from a file", async () => {
		mockFetchForChanges(
			[{ path: "app.ts", status: "modified", staged: false }],
			{
				baseContent: {
					path: "app.ts",
					content: "previous\n",
				},
				diff: {
					path: "app.ts",
					diff: "diff content",
					truncated: false,
				},
			},
		);

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		fireEvent.click(container.querySelector(".changes-file-entry") as Element);

		await waitFor(() => {
			expect(container.querySelector(".changes-diff-view")).not.toBeNull();
			expect(screen.getByTestId("location-search").textContent).toContain(
				"path=app.ts",
			);
		});

		fireEvent.click(screen.getByText("History back"));

		await waitFor(() => {
			expect(listShown(container)).toBe(true);
			expect(screen.getByTestId("location-search").textContent).toBe("");
		});
	});

	test("does not refetch the diff on a status refresh while the editor is open", async () => {
		let diffRequests = 0;

		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input.toString();

			if (url.includes("/api/git/status")) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							files: [{ path: "app.ts", status: "modified", staged: false }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
				);
			}

			if (url.includes("/api/git/diff")) {
				diffRequests += 1;
				return Promise.resolve(
					new Response(
						JSON.stringify({ diff: "diff content", truncated: false }),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
				);
			}

			if (url.includes("/api/git/base-content")) {
				return Promise.resolve(
					new Response("previous\n", {
						status: 200,
						headers: { "Content-Type": "text/plain" },
					}),
				);
			}

			if (url.includes("/api/files/content")) {
				return Promise.resolve(
					new Response("current\n", {
						status: 200,
						headers: {
							"Content-Type": "text/plain",
							"x-file-mtime-ms": "1",
						},
					}),
				);
			}

			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});

		fireEvent.click(container.querySelector(".changes-file-entry") as Element);

		// The editor fetches the diff once to decorate its changes.
		await findEditableEditor(container);
		await waitFor(() => {
			expect(diffRequests).toBe(1);
		});

		// A visibility change would normally refresh status, but the poll is
		// skipped while an editor is open, so the diff is not refetched.
		fireEvent(document, new Event("visibilitychange"));

		await waitFor(() => {
			expect(diffRequests).toBe(1);
		});
	});

	describe("with unsaved edits", () => {
		async function openAndEdit() {
			mockFetchForChanges(
				[{ path: "app.ts", status: "modified", staged: false }],
				{
					baseContent: { path: "app.ts", content: "previous\n" },
					diff: {
						path: "app.ts",
						diff: "@@ -1 +1 @@\n-previous\n+current\n",
						truncated: false,
					},
					fileContent: { path: "app.ts", content: "current\n" },
				},
			);
			const result = renderFilesPage();
			await waitFor(() => {
				expect(
					result.container.querySelectorAll(".changes-file-entry").length,
				).toBe(1);
			});
			fireEvent.click(
				result.container.querySelector(".changes-file-entry") as Element,
			);
			await waitFor(() => {
				expect(result.container.querySelector(".cm-content")).not.toBeNull();
			});

			const { EditorView } = await import("@codemirror/view");
			const view = EditorView.findFromDOM(
				result.container.querySelector(".cm-editor") as HTMLElement,
			);
			act(() => {
				view?.dispatch({ changes: { from: 0, insert: "edited " } });
			});
			await screen.findByText("Unsaved changes");
			return result;
		}

		test("asks before leaving the file", async () => {
			const { container } = await openAndEdit();
			const back = screen.getByRole("button", {
				name: "Back to file list",
			});

			fireEvent.click(back);

			expect(await screen.findByText("Discard unsaved changes?")).toBeDefined();
			expect(container.querySelector(".cm-content") === null).toBe(false);

			// Keeping the edits leaves the editor as it was.
			fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
			expect(screen.queryByText("Discard unsaved changes?") === null).toBe(
				true,
			);
			expect(container.querySelector(".cm-content") === null).toBe(false);

			fireEvent.click(back);
			fireEvent.click(await screen.findByRole("button", { name: "Discard" }));

			await waitFor(() => {
				expect(screen.getByTestId("location-search").textContent).toBe("");
			});
			expect(container.querySelector(".cm-content") === null).toBe(true);
		});

		test("offers Save rather than staging the file as saved", async () => {
			const { container } = await openAndEdit();

			// Staging the whole file acts on the file as saved, not as shown, so
			// the edits are saved first.
			const bar = within(editorBar(container));
			expect(greyed(bar.getByRole("button", { name: "Save" }))).toBe(false);
			expect(bar.queryByRole("button", { name: /^Stage/ }) === null).toBe(true);
		});

		async function reopen(container: HTMLElement) {
			await waitFor(() => {
				expect(container.querySelector(".cm-content") === null).toBe(true);
			});
			fireEvent.click(
				container.querySelector(".changes-file-entry") as Element,
			);
			await waitFor(() => {
				expect(container.querySelector(".cm-content") === null).toBe(false);
			});
		}

		test("offers the edits back after leaving by history", async () => {
			const { container } = await openAndEdit();

			// A back gesture pops the history entry without asking.
			fireEvent.click(screen.getByRole("button", { name: "History back" }));
			await reopen(container);

			fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

			await waitFor(() => {
				expect(container.querySelector(".cm-line")?.textContent).toBe(
					"edited current",
				);
			});
		});

		test("drops the edits when leaving with Discard", async () => {
			const { container } = await openAndEdit();

			fireEvent.click(
				screen.getByRole("button", { name: "Back to file list" }),
			);
			fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
			await reopen(container);

			expect(screen.queryByRole("button", { name: "Restore" }) === null).toBe(
				true,
			);
		});
	});

	test("refetches the diff after a save whose answer leaves it out", async () => {
		let diffRequests = 0;

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				const json = (body: unknown) =>
					Promise.resolve(
						new Response(JSON.stringify(body), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);

				if (url.includes("/api/git/status")) {
					return json({
						files: [{ path: "app.ts", status: "modified", staged: false }],
					});
				}

				if (url.includes("/api/git/diff")) {
					diffRequests += 1;
					return json({ diff: "diff content", truncated: false });
				}

				if (url.includes("/api/git/base-content")) {
					return Promise.resolve(new Response("previous\n", { status: 200 }));
				}

				if (url.includes("/api/files/content")) {
					if (init?.method === "PUT") return json({ mtimeMs: 2 });
					return Promise.resolve(
						new Response("current\n", {
							status: 200,
							headers: { "x-file-mtime-ms": "1" },
						}),
					);
				}

				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
			expect(diffRequests).toBe(1);
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		const save = screen.getByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});
		fireEvent.click(save);

		// The save changed the working tree, so git's diff is fetched afresh.
		await waitFor(() => {
			expect(diffRequests).toBe(2);
		});
	});

	// Serves one changed file whose stage is always refused, so the file stays
	// open for another try. Returns each stage's body.
	function serveRefusedStage(
		file: StatusFile,
		options: { mtimeMs: () => number; savedMtimeMs?: number },
	) {
		const stageBodies: Record<string, unknown>[] = [];
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.includes("/api/git/stage")) {
					stageBodies.push(JSON.parse(String(init?.body)));
					return Promise.resolve(
						json(
							{ error: { code: "FILE_MODIFIED", message: "File changed" } },
							409,
						),
					);
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(json({ files: [file] }));
				}
				if (url.includes("/api/git/diff")) {
					return Promise.resolve(json({ diff: "", truncated: false }));
				}
				if (url.includes("/api/git/base-content")) {
					// The index or HEAD has no modification time to report.
					return Promise.resolve(new Response("previous\n"));
				}
				if (url.includes("/api/files/content")) {
					if (init?.method === "PUT") {
						return Promise.resolve(json({ mtimeMs: options.savedMtimeMs }));
					}
					return Promise.resolve(
						new Response("current\n", {
							headers: { "x-file-mtime-ms": String(options.mtimeMs()) },
						}),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;
		return stageBodies;
	}

	async function openOnlyFile(container: HTMLElement) {
		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
	}

	async function reloadFile(container: HTMLElement) {
		fireEvent.click(
			within(editorBar(container)).getByRole("button", {
				name: "More actions",
			}),
		);
		fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));
	}

	test("stages the whole file under the time of the last save, then of the last reload", async () => {
		let mtimeMs = 1;
		const stageBodies = serveRefusedStage(
			{ path: "app.ts", status: "modified", staged: false },
			{ mtimeMs: () => mtimeMs, savedMtimeMs: 3 },
		);
		const { container } = renderFilesPage();
		await openOnlyFile(container);

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		const save = screen.getByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});
		fireEvent.click(save);
		const stage = () => menuItem(container, "Stage file");
		await waitFor(() => {
			expect(greyed(stage())).toBe(false);
		});
		fireEvent.click(stage());
		await waitFor(() => {
			expect(stageBodies).toEqual([{ path: "app.ts", expectedMtimeMs: 3 }]);
		});

		mtimeMs = 5;
		await reloadFile(container);
		await waitFor(() => {
			expect(greyed(stage())).toBe(false);
		});
		fireEvent.click(stage());
		await waitFor(() => {
			expect(stageBodies.length).toBe(2);
		});
		expect(stageBodies[1]).toEqual({ path: "app.ts", expectedMtimeMs: 5 });
	});

	test("stages a deleted file naming no time, as opened and after a reload", async () => {
		const stageBodies = serveRefusedStage(
			{ path: "app.ts", status: "deleted", staged: false },
			{ mtimeMs: () => 1 },
		);
		const { container } = renderFilesPage();
		await openOnlyFile(container);

		const stage = () => menuItem(container, "Stage deletion");
		await waitFor(() => {
			expect(greyed(stage())).toBe(false);
		});
		fireEvent.click(stage());
		await waitFor(() => {
			expect(stageBodies.length).toBe(1);
		});

		await reloadFile(container);
		await waitFor(() => {
			expect(greyed(stage())).toBe(false);
		});
		fireEvent.click(stage());
		await waitFor(() => {
			expect(stageBodies.length).toBe(2);
		});
		expect(stageBodies).toEqual([{ path: "app.ts" }, { path: "app.ts" }]);
	});

	test("refetches the diff when the editor reloads the file", async () => {
		let diffRequests = 0;

		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input.toString();
			const json = (body: unknown) =>
				Promise.resolve(
					new Response(JSON.stringify(body), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);

			if (url.includes("/api/git/status")) {
				return json({
					files: [{ path: "app.ts", status: "modified", staged: false }],
				});
			}
			if (url.includes("/api/git/diff")) {
				diffRequests += 1;
				return json({ diff: "diff content", truncated: false });
			}
			if (url.includes("/api/git/base-content")) {
				return Promise.resolve(new Response("previous\n", { status: 200 }));
			}
			if (url.includes("/api/files/content")) {
				return Promise.resolve(
					new Response("current\n", {
						status: 200,
						headers: { "x-file-mtime-ms": "1" },
					}),
				);
			}
			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;

		const { container } = renderFilesPage();
		await waitFor(() => {
			expect(container.querySelectorAll(".changes-file-entry").length).toBe(1);
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
			expect(diffRequests).toBe(1);
		});

		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));

		// The file was reread, so git's diff of it is reread too.
		await waitFor(() => {
			expect(diffRequests).toBe(2);
		});
	});

	test("gives an open file the whole screen, with one bar at its foot", async () => {
		mockFetchForChanges(
			[{ path: "app.ts", status: "modified", staged: false }],
			{
				baseContent: { path: "app.ts", content: "previous\n" },
				diff: {
					path: "app.ts",
					diff: "@@ -1 +1 @@\n-previous\n+current\n",
					truncated: false,
				},
				fileContent: { path: "app.ts", content: "current\n" },
			},
		);

		const { container } = renderFilesPage();
		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await findEditableEditor(container);

		// No header, and no row of tabs for the sides.
		const view = container.querySelector(".changes-diff-view") as HTMLElement;
		expect(view.querySelector("header")).toBeNull();
		expect(within(view).queryByRole("tablist")).toBeNull();
		expect(within(view).queryByRole("tab")).toBeNull();
		expect(barContents(editorBar(container))).toEqual([
			"Back to file list",
			"app.ts",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);

		fireEvent.click(
			within(editorBar(container)).getByRole("button", {
				name: "More actions",
			}),
		);
		expect(editorBar(container).contains(screen.getByRole("menu"))).toBe(true);
		expect(
			within(screen.getByRole("menu")).getByRole("menuitem", {
				name: "Stage file",
			}),
		).not.toBeNull();
	});

	test("fills the bar and its menu for each kind of file", async () => {
		// The working tree holds "current", HEAD "previous", and the index
		// whatever the kind of file needs. The editor marks the changes from
		// its own diff, since git's is left empty.
		function mockKind(files: StatusFile[], index: string) {
			globalThis.fetch = mock((input: string | URL | Request) => {
				const url = String(input);
				if (url.includes("/api/git/status")) {
					return Promise.resolve(json({ files }));
				}
				if (url.includes("/api/git/diff")) {
					return Promise.resolve(json({ diff: "", truncated: false }));
				}
				if (url.includes("/api/git/base-content")) {
					return Promise.resolve(
						new Response(url.includes("staged=true") ? "previous\n" : index),
					);
				}
				return Promise.resolve(
					new Response("current\n", { headers: { "x-file-mtime-ms": "1" } }),
				);
			}) as unknown as typeof fetch;
		}
		const unstaged = { path: "app.ts", status: "modified", staged: false };
		const staged = { path: "app.ts", status: "modified", staged: true };
		for (const kind of [
			{
				name: "changed",
				files: [unstaged],
				open: "false",
				action: "Stage file",
				main: "Save",
				side: "Unstaged (greyed out)",
			},
			{
				name: "staged",
				files: [staged],
				index: "current\n",
				open: "true",
				action: "Unstage file",
				main: "Unstage",
				side: "Staged (greyed out)",
			},
			{
				name: "changed and staged",
				files: [unstaged, staged],
				index: "middle\n",
				open: "false",
				action: "Stage file",
				main: "Save",
				side: "Unstaged",
			},
			{
				name: "untracked",
				files: [{ path: "app.ts", status: "untracked", staged: false }],
				open: "false",
				action: "Stage file",
				main: "Save",
				side: "Unstaged (greyed out)",
			},
			{
				name: "unchanged",
				files: [],
				index: "current\n",
				open: "false",
				action: "Stage file",
				main: "Save",
				side: "Unstaged (greyed out)",
				actionGreyed: true,
				noChanges: true,
			},
			{
				name: "deleted",
				files: [{ path: "app.ts", status: "deleted", staged: false }],
				open: "false",
				action: "Stage deletion",
				main: "Stage",
				side: "Unstaged (greyed out)",
				status: "Deleted file",
			},
			{
				name: "deleted and staged",
				files: [{ path: "app.ts", status: "deleted", staged: true }],
				open: "true",
				action: "Unstage deletion",
				main: "Unstage",
				side: "Staged (greyed out)",
				status: "Deleted file",
			},
		]) {
			mockKind(kind.files, kind.index ?? "previous\n");
			const { container } = renderFilesPage([
				`/files?path=app.ts&staged=${kind.open}`,
			]);
			await waitFor(() => {
				expect(container.querySelector(".cm-content")).not.toBeNull();
				expect(barContents(editorBar(container))).toEqual([
					"Back to file list",
					"app.ts",
					kind.main,
					"Previous change",
					"Next change",
					"More actions",
				]);
			});
			const bar = within(editorBar(container));
			await waitFor(() => {
				for (const name of ["Previous change", "Next change"]) {
					expect([
						kind.name,
						greyed(bar.getByRole("button", { name })),
					]).toEqual([kind.name, kind.noChanges === true]);
				}
				expect([kind.name, greyed(menuItem(container, kind.action))]).toEqual([
					kind.name,
					kind.actionGreyed === true,
				]);
			});
			// The main action is a button, greyed out while nothing is picked or
			// edited, so that a pick relabels it rather than adding one.
			expect([kind.name, mainAction(container).tagName]).toEqual([
				kind.name,
				"BUTTON",
			]);
			expect([kind.name, greyed(mainAction(container))]).toEqual([
				kind.name,
				true,
			]);
			expect([kind.name, side(container)]).toEqual([kind.name, kind.side]);
			expect([
				kind.name,
				editorBar(container).querySelector(".text-file-editor-status")
					?.textContent,
			]).toEqual([kind.name, kind.status ?? ""]);
			cleanup();
		}
	});

	test("stages the whole file from the editor's menu and returns to the list", async () => {
		const stageBodies: string[] = [];
		let files: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: false },
		];
		let finishStage = () => {};

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				const json = () =>
					new Response(JSON.stringify({ files }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});

				if (url.includes("/api/git/stage")) {
					stageBodies.push(String(init?.body ?? ""));
					return new Promise<Response>((resolve) => {
						finishStage = () => {
							files = [{ path: "app.ts", status: "modified", staged: true }];
							resolve(json());
						};
					});
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(json());
				}
				if (url.includes("/api/files/content")) {
					return Promise.resolve(
						new Response("current\n", {
							status: 200,
							headers: { "x-file-mtime-ms": "1" },
						}),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const commits = mainActionCommits();
		const { container } = renderFilesPage(
			["/files"],
			{},
			{ ".": [] },
			commits.record,
		);
		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await findEditableEditor(container);

		fireEvent.click(await enabledMenuItem(container, "Stage file"));

		// The menu closes, and the bar says the action is under way in its
		// main action's place, which stays where it was.
		expect(within(editorBar(container)).queryByRole("menu")).toBeNull();
		await waitFor(() => {
			expect(stageBodies.length).toBe(1);
			expect(barContents(editorBar(container))).toEqual([
				"Back to file list",
				"app.ts",
				"Staging...",
				"Previous change",
				"Next change",
				"More actions",
			]);
		});
		expect(greyed(mainAction(container))).toBe(true);
		// The action waits for the server, rather than being sent twice.
		expect(greyed(menuItem(container, "Stage file"))).toBe(true);
		fireEvent.click(
			within(editorBar(container)).getByRole("button", {
				name: "More actions",
			}),
		);
		// It names the text on screen by the modification time it loaded.
		expect(JSON.parse(stageBodies[0])).toEqual({
			path: "app.ts",
			expectedMtimeMs: 1,
		});

		await act(async () => {
			finishStage();
		});
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
		expect(screen.getByLabelText("Unstage app.ts")).not.toBeNull();
		// The bar said so until the list took the file's place.
		expect(commits.shown.slice(commits.shown.indexOf("Staging..."))).toEqual([
			"Staging...",
			"closed",
		]);
	});

	test("refuses to stage the whole file from the menu when it changed on disk", async () => {
		const stageBodies: string[] = [];
		const files: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: false },
		];

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.includes("/api/git/stage")) {
					stageBodies.push(String(init?.body ?? ""));
					return Promise.resolve(
						new Response(
							JSON.stringify({
								error: {
									code: "FILE_MODIFIED",
									message: "File changed on disk since it was loaded",
								},
							}),
							{ status: 409, headers: { "Content-Type": "application/json" } },
						),
					);
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}
				if (url.includes("/api/files/content")) {
					return Promise.resolve(
						new Response("current\n", {
							status: 200,
							headers: { "x-file-mtime-ms": "1" },
						}),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const { container } = renderFilesPage();
		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await findEditableEditor(container);

		fireEvent.click(await enabledMenuItem(container, "Stage file"));

		await screen.findByText(
			"The file changed since it was loaded. Reload before staging.",
		);
		expect(stageBodies.length).toBe(1);
		// The file stays open, with its action offered again, and the bar no
		// longer says it is under way.
		expect(listShown(container)).toBe(false);
		await enabledMenuItem(container, "Stage file");
		expect(mainAction(container).textContent).toBe("Save");
	});

	test("stages an untracked file as shown, then returns to the list", async () => {
		const stageBodies: string[] = [];
		let files: StatusFile[] = [
			{ path: "new.ts", status: "untracked", staged: false },
		];

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				const json = () =>
					new Response(JSON.stringify({ files }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});

				if (url.includes("/api/git/stage")) {
					stageBodies.push(String(init?.body ?? ""));
					files = [{ path: "new.ts", status: "added", staged: true }];
					return Promise.resolve(json());
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(json());
				}
				if (url.includes("/api/git/diff")) {
					return Promise.resolve(
						new Response(
							JSON.stringify({
								diff: "@@ -0,0 +1 @@\n+current\n",
								truncated: false,
							}),
							{ headers: { "Content-Type": "application/json" } },
						),
					);
				}
				if (url.includes("/api/files/content")) {
					return Promise.resolve(
						new Response("current\n", {
							status: 200,
							headers: { "x-file-mtime-ms": "1" },
						}),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const commits = mainActionCommits();
		const { container } = renderFilesPage(
			["/files"],
			{},
			{ ".": [] },
			commits.record,
		);
		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});
		fireEvent.click(container.querySelector(".changes-file-entry") as Element);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		fireEvent.click(await enabledMenuItem(container, "Stage file"));

		// The editor names the version on screen, so a file changed on disk
		// since it loaded is refused rather than staged unseen.
		await waitFor(() => {
			expect(stageBodies.length).toBe(1);
		});
		expect(JSON.parse(stageBodies[0])).toEqual({
			path: "new.ts",
			expectedMtimeMs: 1,
		});

		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
		expect(screen.getByLabelText("Unstage new.ts")).not.toBeNull();
		// The bar said the stage was under way until the list took the file's
		// place.
		expect(commits.shown.slice(commits.shown.indexOf("Staging..."))).toEqual([
			"Staging...",
			"closed",
		]);
	});

	test("refresh button is present", async () => {
		mockFetchForChanges([]);

		renderFilesPage();

		await waitFor(() => {
			const button = screen.getByLabelText("Refresh");
			expect(button).not.toBeNull();
		});
	});

	test("shows last refreshed timestamp after load", async () => {
		mockFetchForChanges([]);

		const { container } = renderFilesPage();

		await waitFor(() => {
			const timestamp = container.querySelector(".changes-timestamp");
			expect(timestamp).not.toBeNull();
			expect(timestamp?.textContent).toContain("Last refreshed");
		});
	});

	test("stages an unstaged file from the list", async () => {
		const stageBodies: string[] = [];
		let files: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: false },
		];

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();

				if (url.includes("/api/git/stage")) {
					stageBodies.push(String(init?.body ?? ""));
					files = [{ path: "app.ts", status: "modified", staged: true }];
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				if (url.includes("/api/git/status")) {
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(screen.getByLabelText("Stage app.ts")).not.toBeNull();
		});

		fireEvent.click(screen.getByLabelText("Stage app.ts"));

		await waitFor(() => {
			expect(stageBodies.length).toBe(1);
			// The list's buttons act on files that were not opened, so they name
			// no version.
			expect(JSON.parse(stageBodies[0])).toEqual({ path: "app.ts" });
		});

		await waitFor(() => {
			const headers = container.querySelectorAll(".changes-section-header");
			expect(headers[0]?.textContent).toContain("Staged");
			expect(screen.getByLabelText("Unstage app.ts")).not.toBeNull();
		});
	});

	test("unstages a whole staged file from the editor's menu and returns to the list", async () => {
		const unstageBodies: string[] = [];
		let files: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: true },
		];

		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();

				if (url.includes("/api/git/unstage")) {
					unstageBodies.push(String(init?.body ?? ""));
					files = [{ path: "app.ts", status: "modified", staged: false }];
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				if (url.includes("/api/git/status")) {
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				if (url.includes("/api/git/diff")) {
					return Promise.resolve(
						new Response(
							JSON.stringify({ diff: "some diff", truncated: false }),
							{
								status: 200,
								headers: { "Content-Type": "application/json" },
							},
						),
					);
				}

				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;

		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelector(".changes-file-entry")).not.toBeNull();
		});

		fireEvent.click(container.querySelector(".changes-file-entry") as Element);

		await waitFor(() => {
			expect(container.querySelector(".changes-diff-view")).not.toBeNull();
		});

		fireEvent.click(await enabledMenuItem(container, "Unstage file"));

		await waitFor(() => {
			expect(unstageBodies.length).toBe(1);
			expect(listShown(container)).toBe(true);
		});
		// The whole file unstages, so no lines are named.
		expect(JSON.parse(unstageBodies[0])).toEqual({ path: "app.ts" });
	});

	test("disables staging and editing when the server refuses writes", async () => {
		mockFetchForChanges(
			[
				{ path: "app.ts", status: "modified", staged: false },
				{ path: "done.ts", status: "modified", staged: true },
			],
			{
				baseContent: { path: "app.ts", content: "const a = 0;\n" },
				diff: {
					path: "app.ts",
					diff: "@@ -1 +1 @@\n-const a = 0;\n+const a = 1;\n",
					truncated: false,
				},
				fileContent: { path: "app.ts", content: "const a = 1;\n" },
			},
		);

		const { container } = renderFilesPage(["/files"], {
			writesAllowed: false,
		});

		await waitFor(() => {
			expect(screen.getByLabelText("Stage app.ts")).not.toBeNull();
		});
		expect(
			(screen.getByLabelText("Stage app.ts") as HTMLButtonElement).disabled,
		).toBe(true);
		expect(
			(screen.getByLabelText("Unstage done.ts") as HTMLButtonElement).disabled,
		).toBe(true);
		expect(screen.getByRole("note").textContent).toContain("Read-only");

		await act(async () => {
			fireEvent.click(screen.getByText("app.ts"));
		});

		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		expect(screen.getByText("Read-only: writes are disabled")).not.toBeNull();
		// The bar offers nothing but Save, greyed out.
		expect(mainAction(container).textContent).toBe("Save");
		expect(greyed(mainAction(container))).toBe(true);
		fireEvent.click(
			within(editorBar(container)).getByRole("button", {
				name: "More actions",
			}),
		);
		const stageButtons = Array.from(
			container.querySelectorAll<HTMLButtonElement>("button:not([role=tab])"),
		).filter((button) => button.textContent?.startsWith("Stage"));
		// Only the menu's whole-file action remains, and it is disabled.
		expect(stageButtons.length).toBe(1);
		const [stageFile] = stageButtons;
		expect(stageFile.textContent).toBe("Stage file");
		expect(screen.getByRole("menu").contains(stageFile)).toBe(true);
		expect(greyed(stageFile)).toBe(true);
		expect(stageFile.title).toBe("The server does not allow changes");
	});

	test("offers no changes until the server says whether it allows them", async () => {
		mockFetchForChanges(
			[{ path: "app.ts", status: "modified", staged: false }],
			{
				baseContent: { path: "app.ts", content: "const a = 0;\n" },
				diff: {
					path: "app.ts",
					diff: "@@ -1 +1 @@\n-const a = 0;\n+const a = 1;\n",
					truncated: false,
				},
				fileContent: { path: "app.ts", content: "const a = 1;\n" },
			},
		);

		const { container } = renderFilesPage(["/files"], {
			writesAllowed: null,
		});

		await waitFor(() => {
			expect(screen.getByLabelText("Stage app.ts")).not.toBeNull();
		});
		const listStage = screen.getByLabelText(
			"Stage app.ts",
		) as HTMLButtonElement;
		expect(listStage.disabled).toBe(true);
		expect(listStage.title).toBe("Stage");
		expect(screen.queryByRole("note")).toBeNull();

		await act(async () => {
			fireEvent.click(screen.getByText("app.ts"));
		});

		// Once the change is drawn, a page that allowed writes would offer its
		// lines for picking.
		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine")).not.toBeNull();
		});
		expect(screen.getByText("Checking write access...")).not.toBeNull();
		expect(screen.queryByText("Read-only: writes are disabled")).toBeNull();
		expect(mainAction(container).textContent).toBe("Save");
		expect(greyed(mainAction(container))).toBe(true);
		expect(container.querySelectorAll(".cm-pickTarget").length).toBe(0);
		const stageFile = menuItem(container, "Stage file");
		expect(greyed(stageFile)).toBe(true);
		expect(stageFile.hasAttribute("title")).toBe(false);
	});

	test("shows the server's message when it refuses a write", async () => {
		const files: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: false },
		];
		const message =
			"Rift is read-only: the server does not allow changes. Set RIFT_ALLOW_WRITES=1 on the server to allow them.";

		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.includes("/api/git/stage")) {
				return Promise.resolve(
					new Response(
						JSON.stringify({ error: { code: "WRITES_DISABLED", message } }),
						{ status: 403, headers: { "Content-Type": "application/json" } },
					),
				);
			}
			if (url.includes("/api/git/status")) {
				return Promise.resolve(
					new Response(JSON.stringify({ files }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
			}
			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;

		renderFilesPage();

		await waitFor(() => {
			expect(screen.getByLabelText("Stage app.ts")).not.toBeNull();
		});
		fireEvent.click(screen.getByLabelText("Stage app.ts"));

		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain(message);
		});
	});
});

describe("committing", () => {
	const STAGED: StatusFile[] = [
		{ path: "app.ts", status: "modified", staged: true },
	];
	const COMMIT = "0123456789abcdef0123456789abcdef01234567";

	// Serves the status as `files`, and answers a commit with `commit`, which
	// leaves nothing staged.
	function mockFetchForCommit(
		files: StatusFile[],
		commit: { status: number; body: unknown } = {
			status: 200,
			body: { commit: COMMIT, files: [] },
		},
	) {
		const commitBodies: unknown[] = [];
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.includes("/api/git/commit")) {
					commitBodies.push(JSON.parse(String(init?.body)));
					return Promise.resolve(
						new Response(JSON.stringify(commit.body), {
							status: commit.status,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(
						new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;
		return commitBodies;
	}

	function messageBox() {
		return screen.findByRole("textbox", { name: "Commit message" });
	}

	function commitButton() {
		return screen.getByRole("button", { name: "Commit" });
	}

	test("offers a commit box only while changes are staged", async () => {
		mockFetchForCommit([{ path: "app.ts", status: "modified", staged: false }]);
		renderFilesPage();
		await screen.findByLabelText("Stage app.ts");
		expect(
			screen.queryByRole("textbox", { name: "Commit message" }),
		).toBeNull();

		cleanup();
		mockFetchForCommit(STAGED);
		renderFilesPage();
		expect(await messageBox()).toBeDefined();
	});

	test("offers Commit only once the message has some text", async () => {
		mockFetchForCommit(STAGED);
		renderFilesPage();
		const box = await messageBox();
		expect(commitButton().hasAttribute("disabled")).toBe(true);

		fireEvent.change(box, { target: { value: " \n " } });
		expect(commitButton().hasAttribute("disabled")).toBe(true);

		fireEvent.change(box, { target: { value: "Change the app" } });
		expect(commitButton().hasAttribute("disabled")).toBe(false);
	});

	test("commits the message, then clears it and shows the new commit", async () => {
		const commitBodies = mockFetchForCommit(STAGED);
		renderFilesPage();
		const message = "Change the app\n\n- Explain why.";
		fireEvent.change(await messageBox(), { target: { value: message } });

		fireEvent.click(commitButton());

		await screen.findByText("Committed 0123456");
		expect(commitBodies).toEqual([{ message }]);
		expect(screen.getByText("Working tree clean")).toBeDefined();
		expect(
			globalThis.localStorage.getItem("rift:commit-draft:test-repo"),
		).toBeNull();
	});

	test("keeps an unsent message for when the list comes back", async () => {
		mockFetchForCommit(STAGED);
		renderFilesPage();
		fireEvent.change(await messageBox(), {
			target: { value: "Change the app" },
		});

		cleanup();
		renderFilesPage();

		expect(((await messageBox()) as HTMLTextAreaElement).value).toBe(
			"Change the app",
		);
	});

	test("shows git's message when the commit fails, and keeps the message", async () => {
		const failure = "pre-commit hook refused the commit";
		mockFetchForCommit(STAGED, {
			status: 500,
			body: { error: { code: "GIT_ERROR", message: failure } },
		});
		renderFilesPage();
		const box = await messageBox();
		fireEvent.change(box, { target: { value: "Change the app" } });

		fireEvent.click(commitButton());

		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain(failure);
		});
		expect((box as HTMLTextAreaElement).value).toBe("Change the app");
		expect(commitButton().hasAttribute("disabled")).toBe(false);
	});

	test("keeps the message, and reads the list afresh, when the commit gets no answer", async () => {
		mockFetchForCommit(STAGED);
		const answer = globalThis.fetch;
		let statusReads = 0;
		globalThis.fetch = mock((input: string | URL | Request) => {
			if (String(input).includes("/api/git/status")) statusReads += 1;
			return String(input).includes("/api/git/commit")
				? Promise.reject(new TypeError("Failed to fetch"))
				: answer(input);
		}) as unknown as typeof fetch;
		renderFilesPage();
		const box = await messageBox();
		fireEvent.change(box, { target: { value: "Change the app" } });
		const readsBefore = statusReads;

		fireEvent.click(commitButton());

		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain(
				WRITE_UNANSWERED_MESSAGE,
			);
		});
		await waitFor(() => {
			expect(statusReads).toBe(readsBefore + 1);
		});
		expect((box as HTMLTextAreaElement).value).toBe("Change the app");
		expect(globalThis.localStorage.getItem("rift:commit-draft:test-repo")).toBe(
			"Change the app",
		);
	});

	test("takes the stored draft each time the box appears", async () => {
		let files = STAGED;
		globalThis.fetch = mock((input: string | URL | Request) =>
			Promise.resolve(
				String(input).includes("/api/git/status")
					? new Response(JSON.stringify({ files }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						})
					: new Response("Not found", { status: 404 }),
			),
		) as unknown as typeof fetch;
		renderFilesPage();
		fireEvent.change(await messageBox(), {
			target: { value: "Change the app" },
		});

		// The message is committed from elsewhere, as by this page before it
		// was left and reopened, which clears the stored draft.
		globalThis.localStorage.removeItem("rift:commit-draft:test-repo");
		files = [];
		fireEvent.click(screen.getByLabelText("Refresh"));
		await screen.findByText("Working tree clean");

		// The box must appear holding the stored draft, not show the earlier
		// message until a later render replaces it, so note what it first holds.
		let firstShown: string | undefined;
		const observer = new MutationObserver(() => {
			const box = screen.queryByRole("textbox", { name: "Commit message" });
			firstShown ??= (box as HTMLTextAreaElement | null)?.value;
		});
		observer.observe(document.body, { childList: true, subtree: true });
		files = STAGED;
		fireEvent.click(screen.getByLabelText("Refresh"));
		await messageBox();
		observer.disconnect();

		expect(firstShown).toBe("");
	});

	test("offers no commit when the server refuses writes", async () => {
		mockFetchForCommit(STAGED);
		renderFilesPage(["/files"], { writesAllowed: false });
		const box = await messageBox();
		fireEvent.change(box, { target: { value: "Change the app" } });

		expect(box.hasAttribute("disabled")).toBe(true);
		expect(commitButton().hasAttribute("disabled")).toBe(true);
	});
});

describe("switching between a file's unstaged and staged changes", () => {
	const BOTH: StatusFile[] = [
		{ path: "app.ts", status: "modified", staged: false },
		{ path: "app.ts", status: "modified", staged: true },
	];

	function mockFile(files: StatusFile[]) {
		mockFetchForChanges(files, {
			baseContent: { path: "app.ts", content: "previous\n" },
			diff: {
				path: "app.ts",
				diff: "@@ -1 +1 @@\n-previous\n+current\n",
				truncated: false,
			},
			fileContent: { path: "app.ts", content: "current\n" },
		});
	}

	// Each side's editor, and whether it is the one on screen.
	function editors(container: HTMLElement) {
		return [...container.querySelectorAll(".changes-editor-view")].map(
			(view) =>
				view.classList.contains("changes-editor-view--hidden")
					? "hidden"
					: "shown",
		);
	}

	test("greys out the file's name while the other side has no changes", async () => {
		mockFile([{ path: "app.ts", status: "modified", staged: false }]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);

		await waitFor(() => {
			expect(side(container)).toBe("Unstaged (greyed out)");
		});
		expect(editors(container)).toEqual(["shown"]);

		switchSide(container);
		expect(side(container)).toBe("Unstaged (greyed out)");
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=app.ts&staged=false",
		);
	});

	test("shows the other side at once, without loading it again", async () => {
		mockFile(BOTH);
		const { container } = renderFilesPage([
			"/files",
			"/files?path=app.ts&staged=false",
		]);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		expect(side(container)).toBe("Unstaged");
		expect(editors(container)).toEqual(["shown", "hidden"]);
		const { calls } = (
			globalThis.fetch as unknown as { mock: { calls: unknown[] } }
		).mock;
		const before = calls.length;

		switchSide(container);

		expect(side(container)).toBe("Staged");
		expect(editors(container)).toEqual(["hidden", "shown"]);
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=app.ts&staged=true",
		);
		expect(calls.length).toBe(before);

		// The switch replaced the file's history entry, so Back leaves the file.
		fireEvent.click(screen.getByRole("button", { name: "History back" }));
		await waitFor(() => {
			expect(screen.getByTestId("location-search").textContent).toBe("");
		});
	});

	// Answers every request the open file makes, the status with `files`, and a
	// stage or unstage with `answer`.
	function mockFileRequests(
		files: StatusFile[],
		urls: string[] = [],
		answer: StatusFile[] = files,
	) {
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				urls.push(url);
				const json = (body: unknown) =>
					Promise.resolve(
						new Response(JSON.stringify(body), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				if (init?.method === "POST") return json({ files: answer });
				if (url.includes("/api/git/status")) return json({ files });
				if (url.includes("/api/git/diff")) {
					return json({
						diff: "@@ -1 +1 @@\n-previous\n+current\n",
						truncated: false,
					});
				}
				if (url.includes("/api/git/base-content")) {
					return Promise.resolve(new Response("previous\n"));
				}
				return Promise.resolve(
					new Response("current\n", { headers: { "x-file-mtime-ms": "1" } }),
				);
			},
		) as unknown as typeof fetch;
		return urls;
	}

	async function enabledStrip(name: string) {
		const strip = await screen.findByRole("button", { name });
		await waitFor(() => {
			expect(strip.getAttribute("aria-disabled")).toBe("false");
		});
		return strip;
	}

	test("reloads the staged side when the working tree stages lines and the answer gives no context", async () => {
		const urls = mockFileRequests(BOTH);
		renderFilesPage(["/files?path=app.ts&staged=false"]);
		const strip = await enabledStrip("Stage the change at line 1");
		// The staged side's content is the index blob, read through
		// base-content with staged=false, and keyed by its reload count.
		const stagedContentReloads = () =>
			urls.filter(
				(url) =>
					url.includes("/api/git/base-content") &&
					url.includes("staged=false") &&
					url.includes("_reload=0.1"),
			).length;
		expect(stagedContentReloads()).toBe(0);

		fireEvent.click(strip);

		await waitFor(() => {
			expect(stagedContentReloads()).toBe(1);
		});
	});

	test("keeps an edited working tree on offer when git sees no change in it", async () => {
		// Everything is staged, so git reports no unstaged change, but the
		// working tree is open and edited.
		mockFileRequests([{ path: "app.ts", status: "modified", staged: true }]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await screen.findByText("Unsaved changes");

		switchSide(container);

		expect(side(container)).toBe("Staged");
		expect(editors(container)).toEqual(["hidden", "shown"]);
		switchSide(container);
		expect(view?.state.doc.toString()).toBe("edited current\n");
	});

	test("shows the edited working tree after unstaging the whole file", async () => {
		const urls = mockFileRequests(BOTH);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await screen.findByText("Unsaved changes");
		switchSide(container);

		fireEvent.click(await enabledMenuItem(container, "Unstage file"));

		await waitFor(() => {
			expect(urls.some((url) => url.includes("/api/git/unstage"))).toBe(true);
			expect(side(container)).toBe("Unstaged");
		});
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=app.ts&staged=false",
		);
		expect(view?.state.doc.toString()).toBe("edited current\n");
	});

	test("says on the side it came from that a whole-file unstage is under way", async () => {
		mockFileRequests(
			BOTH,
			[],
			[{ path: "app.ts", status: "modified", staged: false }],
		);
		// The unstage answers once the test lets it.
		const answer = globalThis.fetch;
		let release = () => {};
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				if (init?.method !== "POST") return answer(input, init);
				return new Promise<Response>((resolve) => {
					release = () => resolve(answer(input, init));
				});
			},
		) as unknown as typeof fetch;
		const { container } = renderFilesPage(["/files?path=app.ts&staged=true"]);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		expect(mainAction(container).textContent).toBe("Unstage");

		fireEvent.click(await enabledMenuItem(container, "Unstage file"));

		await waitFor(() => {
			expect(mainAction(container).textContent).toBe("Unstaging...");
		});
		expect(greyed(mainAction(container))).toBe(true);
		// The working tree, out of sight behind it, says nothing of it.
		expect(
			container.querySelector(
				".changes-editor-view--hidden .text-file-editor-action",
			)?.textContent,
		).toBe("Save");

		await act(async () => {
			release();
		});
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
	});

	test("stages lines of an untracked file and stays in it, with the rest unstaged", async () => {
		const blobs = `${"0".repeat(40)}..${"3".repeat(40)}`;
		const newFile = (...lines: string[]) =>
			[
				"diff --git a/new.txt b/new.txt",
				"new file mode 100644",
				`index ${blobs}`,
				"--- /dev/null",
				"+++ b/new.txt",
				`@@ -0,0 +1,${lines.length} @@`,
				...lines.map((line) => `+${line}`),
				"",
			].join("\n");
		let files: StatusFile[] = [
			{ path: "new.txt", status: "untracked", staged: false },
		];
		// What the index holds of the file, once some of it is staged.
		let index: string | null = null;
		const stageBodies: unknown[] = [];
		const urls: string[] = [];
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				urls.push(url);
				const json = (body: unknown) =>
					Promise.resolve(
						new Response(JSON.stringify(body), {
							headers: { "Content-Type": "application/json" },
						}),
					);
				if (url.includes("/api/git/stage")) {
					stageBodies.push(JSON.parse(String(init?.body)));
					index = "two\n";
					files = [
						{ path: "new.txt", status: "added", staged: true },
						{ path: "new.txt", status: "modified", staged: false },
					];
					return json({
						files,
						context: {
							unstagedDiff: {
								diff: "@@ -1 +1,3 @@\n+one\n two\n+three\n",
								truncated: false,
							},
							stagedDiff: { diff: newFile("two"), truncated: false },
							index: { content: index },
							head: {
								status: 404,
								error: { code: "NOT_FOUND", message: "Base file not found" },
							},
						},
					});
				}
				if (url.includes("/api/git/status")) return json({ files });
				if (url.includes("/api/git/diff")) {
					const diff = url.includes("untracked=true")
						? newFile("one", "two", "three")
						: url.includes("staged=true")
							? newFile("two")
							: "@@ -1 +1,3 @@\n+one\n two\n+three\n";
					return json({ diff, truncated: false });
				}
				if (url.includes("/api/git/base-content")) {
					return Promise.resolve(
						index !== null && url.includes("staged=false")
							? new Response(index)
							: new Response("Not found", { status: 404 }),
					);
				}
				return Promise.resolve(
					new Response("one\ntwo\nthree\n", {
						headers: { "x-file-mtime-ms": "1" },
					}),
				);
			},
		) as unknown as typeof fetch;
		const { container } = renderFilesPage(["/files?path=new.txt&staged=false"]);
		// The lines the editor on screen offers to pick, once git's diff has
		// placed them.
		const shownTargets = () => {
			const targets = [
				...container.querySelectorAll<HTMLElement>(
					".changes-editor-view:not(.changes-editor-view--hidden) .cm-pickTarget",
				),
			];
			return targets.some((target) =>
				target.classList.contains("cm-pickTarget--waiting"),
			)
				? "waiting"
				: targets.map((target) => target.dataset.pickLine);
		};

		await waitFor(() => {
			expect(shownTargets()).toEqual(["1", "2", "3"]);
		});
		expect(side(container)).toBe("Unstaged (greyed out)");
		act(() => {
			fireEvent.click(
				container.querySelector(
					'.cm-pickTarget[data-pick-line="2"]',
				) as Element,
			);
		});
		const stage = await screen.findByRole("button", { name: "Stage 1 line" });
		await waitFor(() => {
			expect(greyed(stage)).toBe(false);
		});
		fireEvent.click(stage);

		// The file is now a staged new file with the rest of its lines unstaged,
		// and the editor stays open on the lines still to stage.
		await waitFor(() => {
			expect(side(container)).toBe("Unstaged");
			expect(shownTargets()).toEqual(["1", "3"]);
		});
		// The stage builds the staged side, so it asks for HEAD's copy too.
		expect(stageBodies).toEqual([
			{
				path: "new.txt",
				ranges: [[2, 2]],
				expectedBlobs: blobs,
				untracked: true,
				context: { head: true },
			},
		]);
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=new.txt&staged=false",
		);

		// The staged side, which the stage brought, opens from the stage's
		// answer too.
		switchSide(container);
		await waitFor(() => {
			expect(shownTargets()).toEqual(["1"]);
		});
		// The stage's answer gives the file's new status and both sides'
		// context, so neither side asks for anything: not the status again, nor
		// the diff against the index that the working tree needs now, nor the
		// staged side's text or HEAD's copy.
		expect(
			urls.slice(urls.findIndex((url) => url.includes("/api/git/stage")) + 1),
		).toEqual([]);

		// The list shows the file in both sections.
		fireEvent.click(backButton(container));
		await waitFor(() => {
			expect(sectionHeaders(container)).toEqual([
				"Staged1",
				"Unstaged1",
				"Unchanged",
			]);
		});
		expect(screen.getByLabelText("Unstage new.txt")).not.toBeNull();
		expect(screen.getByLabelText("Stage new.txt")).not.toBeNull();
	});

	test("offers only Stage file for an untracked file its diff does not describe exactly", async () => {
		mockFetchForChanges(
			[{ path: "latin.txt", status: "untracked", staged: false }],
			{
				diff: {
					path: "latin.txt",
					diff: "@@ -0,0 +1 @@\n+caf\uFFFD\n",
					truncated: false,
					exact: false,
				},
				fileContent: { path: "latin.txt", content: "caf\uFFFD\n" },
			},
		);
		const { container } = renderFilesPage([
			"/files?path=latin.txt&staged=false",
		]);

		await findEditableEditor(container);
		await enabledMenuItem(container, "Stage file");
		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine--added")).not.toBeNull();
			expect(container.querySelector(".cm-pickTarget") === null).toBe(true);
		});
		expect(container.querySelector(".cm-changeStrip") === null).toBe(true);
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("updates the list from an unstage's answer, without asking for the status", async () => {
		const urls = mockFileRequests(
			BOTH,
			[],
			[{ path: "app.ts", status: "modified", staged: false }],
		);
		// The index holds the staged change.
		const answer = globalThis.fetch;
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (
					url.includes("/api/git/base-content") &&
					url.includes("staged=false")
				) {
					urls.push(url);
					return Promise.resolve(new Response("current\n"));
				}
				return answer(input, init);
			},
		) as unknown as typeof fetch;
		const { container } = renderFilesPage(["/files?path=app.ts&staged=true"]);
		const strip = await enabledStrip("Unstage the change at line 1");
		const before = urls.length;

		fireEvent.click(strip);
		await waitFor(() => {
			expect(
				urls.slice(before).some((url) => url.includes("/api/git/unstage")),
			).toBe(true);
		});
		fireEvent.click(backButton(container));

		// Nothing is staged now.
		await waitFor(() => {
			expect(sectionHeaders(container)).toEqual(["Unstaged1", "Unchanged"]);
		});
		expect(
			urls.slice(before).some((url) => url.includes("/api/git/status")),
		).toBe(false);
	});

	test("rereads the status on a reload", async () => {
		const urls = mockFileRequests(BOTH);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		const statusReads = () =>
			urls.filter((url) => url.includes("/api/git/status")).length;
		const before = statusReads();

		// The menu of the side on screen sits in its bar.
		const bar = within(editorBar(container));
		fireEvent.click(bar.getByRole("button", { name: "More actions" }));
		fireEvent.click(bar.getByRole("menuitem", { name: "Reload" }));

		await waitFor(() => {
			expect(statusReads()).toBe(before + 1);
		});
	});

	test("keeps unsaved edits across a switch", async () => {
		mockFile(BOTH);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await screen.findByText("Unsaved changes");

		switchSide(container);
		switchSide(container);

		expect(view?.state.doc.toString()).toBe("edited current\n");
		expect(screen.getByText("Unsaved changes")).toBeDefined();
	});
});

describe("staging and unstaging from the editor", () => {
	// A file whose first and third lines are changed in the working tree.
	const HEAD = "one\ntwo\nthree\n";
	const WORKING = "ONE\ntwo\nTHREE\n";

	interface RepoState {
		files: StatusFile[];
		index: string;
		unstagedDiff: string;
		stagedDiff: string;
	}

	// Nothing staged.
	const NONE_STAGED: RepoState = {
		files: [{ path: "app.ts", status: "modified", staged: false }],
		index: HEAD,
		unstagedDiff: "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n-three\n+THREE\n",
		stagedDiff: "",
	};
	// The first line's change staged.
	const FIRST_STAGED: RepoState = {
		files: [
			{ path: "app.ts", status: "modified", staged: true },
			{ path: "app.ts", status: "modified", staged: false },
		],
		index: "ONE\ntwo\nthree\n",
		unstagedDiff: "@@ -1,3 +1,3 @@\n ONE\n two\n-three\n+THREE\n",
		stagedDiff: "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n three\n",
	};
	// Both changes staged.
	const BOTH_STAGED: RepoState = {
		files: [{ path: "app.ts", status: "modified", staged: true }],
		index: WORKING,
		unstagedDiff: "",
		stagedDiff: "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n-three\n+THREE\n",
	};

	// Serves the repo in each state in turn, moving to the next on each stage
	// or unstage, which answers with that state's changes and, when asked,
	// the file's context in it, as the server does. Returns every request, by
	// method and URL, and each stage's and unstage's body.
	function serveRepo(
		states: RepoState[],
		{ head, working } = { head: HEAD, working: WORKING },
	) {
		let at = 0;
		const requests: string[] = [];
		const bodies: unknown[] = [];
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				requests.push(`${init?.method ?? "GET"} ${url}`);
				if (init?.method === "POST") at += 1;
				const state = states[at];
				if (init?.method === "POST") {
					const body = JSON.parse(String(init.body));
					bodies.push(body);
					const context = body.context && {
						unstagedDiff: { diff: state.unstagedDiff, truncated: false },
						stagedDiff: { diff: state.stagedDiff, truncated: false },
						index: { content: state.index },
						...(body.context.head ? { head: { content: head } } : {}),
					};
					return Promise.resolve(json({ files: state.files, context }));
				}
				if (url.includes("/api/git/status")) {
					return Promise.resolve(json({ files: state.files }));
				}
				if (url.includes("/api/git/diff")) {
					return Promise.resolve(
						json({
							diff: url.includes("staged=true")
								? state.stagedDiff
								: state.unstagedDiff,
							truncated: false,
						}),
					);
				}
				if (url.includes("/api/git/base-content")) {
					return Promise.resolve(
						new Response(url.includes("staged=true") ? head : state.index),
					);
				}
				return Promise.resolve(
					new Response(working, { headers: { "x-file-mtime-ms": "1" } }),
				);
			},
		) as unknown as typeof fetch;
		return Object.assign(requests, { bodies });
	}

	// The view of the file's side named, shown or not.
	function sideView(container: HTMLElement, name: "Staged" | "Unstaged") {
		const found = [...container.querySelectorAll(".changes-editor-view")].find(
			(view) =>
				view.querySelector(".text-file-editor-name-side")?.firstChild
					?.textContent === name,
		);
		if (!found) throw new Error(`no ${name} side`);
		return found as HTMLElement;
	}

	// A side's strips, each by its button's label, greyed out or not.
	function strips(view: HTMLElement) {
		return [...view.querySelectorAll(".cm-changeStripButton")].map(
			(button) =>
				`${button.getAttribute("aria-label")}${greyed(button) ? " (greyed out)" : ""}`,
		);
	}

	async function editorOf(view: HTMLElement) {
		const { EditorView } = await import("@codemirror/view");
		const editor = EditorView.findFromDOM(
			view.querySelector(".cm-editor") as HTMLElement,
		);
		if (!editor) throw new Error("no editor");
		return editor;
	}

	test("stages a change from its strip with one request, and draws both sides from the answer", async () => {
		const requests = serveRepo([NONE_STAGED, FIRST_STAGED, BOTH_STAGED]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		expect(side(container)).toBe("Unstaged (greyed out)");
		const before = requests.length;

		fireEvent.click(
			screen.getByRole("button", { name: "Stage the change at line 1" }),
		);

		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 3",
			]);
		});
		// The staged side, which the stage brought, is built from the answer
		// too, behind the working tree.
		expect(side(container)).toBe("Unstaged");
		const staged = sideView(container, "Staged");
		await waitFor(() => {
			expect(strips(staged)).toEqual(["Unstage the change at line 1"]);
		});
		expect((await editorOf(staged)).state.doc.toString()).toBe(
			FIRST_STAGED.index,
		);
		expect(requests.slice(before)).toEqual([
			"POST /api/git/stage?repo=test-repo",
		]);

		// The staged side is built now, and keeps HEAD's copy, which no stage
		// changes, so the next stage asks for the context without it.
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 3",
			]);
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Stage the change at line 3" }),
		);
		await waitFor(() => {
			expect(strips(staged)).toEqual([
				"Unstage the change at line 1",
				"Unstage the change at line 3",
			]);
		});
		expect(requests.slice(before)).toEqual([
			"POST /api/git/stage?repo=test-repo",
			"POST /api/git/stage?repo=test-repo",
		]);
		expect(requests.bodies).toEqual([
			{ path: "app.ts", ranges: [[1, 1]], context: { head: true } },
			{ path: "app.ts", ranges: [[3, 3]], context: { head: false } },
		]);
	});

	test("updates the staged side's text in place when the working tree stages a change", async () => {
		const requests = serveRepo([FIRST_STAGED, BOTH_STAGED]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		const staged = await waitFor(() => sideView(container, "Staged"));
		await waitFor(() => {
			expect(strips(staged)).toEqual(["Unstage the change at line 1"]);
		});
		const editor = await editorOf(staged);
		const cursorLine = () =>
			editor.state.doc.lineAt(editor.state.selection.main.head).number;
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 3",
			]);
		});
		// The staged side, behind the working tree, opened at its change.
		expect(cursorLine()).toBe(1);
		const before = requests.length;

		fireEvent.click(
			screen.getByRole("button", { name: "Stage the change at line 3" }),
		);

		await waitFor(() => {
			expect(strips(staged)).toEqual([
				"Unstage the change at line 1",
				"Unstage the change at line 3",
			]);
		});
		// Compared as booleans, since printing editor views on a mismatch
		// would take the test runner practically forever.
		expect((await editorOf(staged)) === editor).toBe(true);
		expect(editor.state.doc.toString()).toBe(BOTH_STAGED.index);
		expect(requests.slice(before)).toEqual([
			"POST /api/git/stage?repo=test-repo",
		]);
		// It moved to the change just staged, so switching to it shows it.
		expect(cursorLine()).toBe(3);
		switchSide(container);
		// Nothing is left unstaged.
		expect(side(container)).toBe("Staged (greyed out)");
		expect(cursorLine()).toBe(3);
	});

	test("unstages a change with one request, and leaves no strip once the last has gone", async () => {
		const requests = serveRepo([FIRST_STAGED, NONE_STAGED]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=true"]);
		const staged = await waitFor(() => sideView(container, "Staged"));
		await waitFor(() => {
			expect(strips(staged)).toEqual(["Unstage the change at line 1"]);
		});
		const editor = await editorOf(staged);
		const before = requests.length;

		fireEvent.click(
			screen.getByRole("button", { name: "Unstage the change at line 1" }),
		);

		await waitFor(() => {
			expect(editor.state.doc.toString()).toBe(HEAD);
		});
		// Nothing is staged now, so the side shows the index as HEAD has it,
		// with nothing to unstage and no strip, greyed out or not.
		expect(strips(staged)).toEqual([]);
		expect(staged.querySelector(".cm-deletedChunk") === null).toBe(true);
		expect(staged.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
		expect(side(container)).toBe("Staged");
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		expect(requests.slice(before)).toEqual([
			"POST /api/git/unstage?repo=test-repo",
		]);
	});

	test("asks for no context when it leaves the file or the list stays", async () => {
		const requests = serveRepo([
			NONE_STAGED,
			BOTH_STAGED,
			NONE_STAGED,
			BOTH_STAGED,
		]);
		const { container } = renderFilesPage(["/files"]);

		// The list's button, and the menu's action on the whole file, which
		// returns to the list.
		fireEvent.click(await screen.findByLabelText("Stage app.ts"));
		await waitFor(() => {
			expect(requests.bodies.length).toBe(1);
		});
		fireEvent.click(await screen.findByLabelText("Unstage app.ts"));
		await waitFor(() => {
			expect(requests.bodies.length).toBe(2);
		});
		fireEvent.click(
			(await screen.findByLabelText("Stage app.ts"))
				.closest(".changes-file-row")
				?.querySelector(".changes-file-entry") as Element,
		);
		await findEditableEditor(container);
		fireEvent.click(await enabledMenuItem(container, "Stage file"));
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});

		expect(requests.bodies).toEqual([
			{ path: "app.ts" },
			{ path: "app.ts" },
			{ path: "app.ts", expectedMtimeMs: 1 },
		]);
	});

	test("unstages the whole file under unsaved edits from the answer, without drawing the staged side's new text", async () => {
		const requests = serveRepo([FIRST_STAGED, NONE_STAGED]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		const staged = await waitFor(() => sideView(container, "Staged"));
		await waitFor(() => {
			expect(strips(staged)).toEqual(["Unstage the change at line 1"]);
		});
		const working = await editorOf(sideView(container, "Unstaged"));
		act(() => {
			working.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await screen.findByText("Unsaved changes");
		switchSide(container);
		expect(side(container)).toBe("Staged");
		// Each text the staged side's editor takes from here on.
		const stagedEditor = await editorOf(staged);
		const taken: string[] = [];
		const dispatch = stagedEditor.dispatch.bind(stagedEditor);
		stagedEditor.dispatch = ((
			...specs: Parameters<typeof stagedEditor.dispatch>
		) => {
			const before = stagedEditor.state.doc;
			dispatch(...specs);
			if (stagedEditor.state.doc !== before) {
				taken.push(stagedEditor.state.doc.toString());
			}
		}) as typeof stagedEditor.dispatch;
		const before = requests.length;
		// Each time the staged side, on screen, stops saying that the unstage
		// is under way.
		let offeredAgain = 0;
		const observer = new MutationObserver(() => {
			const shown = container.querySelector(
				".changes-editor-view:not(.changes-editor-view--hidden)",
			);
			const name = shown?.querySelector(".text-file-editor-name-side")
				?.firstChild?.textContent;
			const main = shown?.querySelector(".text-file-editor-action");
			if (name === "Staged" && main?.textContent !== "Unstaging...") {
				offeredAgain += 1;
			}
		});

		fireEvent.click(await enabledMenuItem(container, "Unstage file"));
		expect(mainAction(container).textContent).toBe("Unstaging...");
		observer.observe(container, {
			subtree: true,
			childList: true,
			attributes: true,
		});

		await waitFor(() => {
			expect(side(container)).toBe("Unstaged (greyed out)");
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		observer.disconnect();
		// The action ends with the switch, not before it.
		expect(offeredAgain).toBe(0);
		// The staged side closed as the working tree came on screen, never
		// having drawn the index's new text, and the working tree drew its
		// changes against the index from the answer, keeping the edits.
		expect(taken).toEqual([]);
		expect(container.querySelectorAll(".changes-editor-view").length).toBe(1);
		expect(working.state.doc.toString()).toBe(`edited ${WORKING}`);
		expect(requests.slice(before)).toEqual([
			"POST /api/git/unstage?repo=test-repo",
		]);
		expect(requests.bodies).toEqual([
			{ path: "app.ts", context: { head: false } },
		]);
	});

	test("ends a whole-file unstage under unsaved edits, so a staged side that a stage brings back says nothing of it", async () => {
		serveRepo([FIRST_STAGED, NONE_STAGED, FIRST_STAGED]);
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		const staged = await waitFor(() => sideView(container, "Staged"));
		await waitFor(() => {
			expect(strips(staged)).toEqual(["Unstage the change at line 1"]);
		});
		const working = await editorOf(sideView(container, "Unstaged"));
		act(() => {
			working.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await screen.findByText("Unsaved changes");
		switchSide(container);
		fireEvent.click(await enabledMenuItem(container, "Unstage file"));
		await waitFor(() => {
			expect(side(container)).toBe("Unstaged (greyed out)");
		});

		// With the edits gone, a change staged from its strip brings the
		// staged side back.
		act(() => {
			working.dispatch({ changes: { from: 0, to: "edited ".length } });
		});
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Stage the change at line 1" }),
		);
		await waitFor(() => {
			expect(side(container)).toBe("Unstaged");
		});
		switchSide(container);

		expect(side(container)).toBe("Staged");
		expect(mainAction(container).textContent).toBe("Unstage");
		await enabledMenuItem(container, "Unstage file");
	});

	test("reads a file's context afresh when it opens again after a stage", async () => {
		const requests = serveRepo([NONE_STAGED, FIRST_STAGED]);
		const { container } = renderFilesPage([
			"/files",
			"/files?path=app.ts&staged=false",
		]);
		fireEvent.click(
			await screen.findByRole("button", { name: "Stage the change at line 1" }),
		);
		await waitFor(() => {
			expect(strips(sideView(container, "Unstaged"))).toEqual([
				"Stage the change at line 3",
			]);
		});
		fireEvent.click(backButton(container));
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
		const before = requests.length;

		// The file opens again from its unstaged row.
		const row = screen
			.getByLabelText("Stage app.ts")
			.closest(".changes-file-row");
		fireEvent.click(row?.querySelector(".changes-file-entry") as Element);

		// Changes from outside Rift may have reached the index meanwhile, so
		// the stage's answer is not taken again: each side reads its
		// comparison and diff, and the staged side its text.
		await waitFor(() => {
			expect(
				requests
					.slice(before)
					.filter((request) => /\/api\/git\/(diff|base-content)/.test(request))
					.length,
			).toBe(5);
		});
	});

	describe("from a change's strip, then going to the next change", () => {
		// The first change adds a line, so unstaging it moves the second, at
		// line 4, up to line 3 in the index.
		const FILES = {
			head: "one\ntwo\nthree\nfour\n",
			working: "ONE\nextra\ntwo\nTHREE\nfour\n",
		};
		const BOTH_CHANGES =
			"@@ -1,4 +1,5 @@\n-one\n+ONE\n+extra\n two\n-three\n+THREE\n four\n";
		const PART_STAGED: StatusFile[] = [
			{ path: "app.ts", status: "modified", staged: true },
			{ path: "app.ts", status: "modified", staged: false },
		];
		const NOTHING: RepoState = {
			files: [{ path: "app.ts", status: "modified", staged: false }],
			index: FILES.head,
			unstagedDiff: BOTH_CHANGES,
			stagedDiff: "",
		};
		const FIRST: RepoState = {
			files: PART_STAGED,
			index: "ONE\nextra\ntwo\nthree\nfour\n",
			unstagedDiff:
				"@@ -1,5 +1,5 @@\n ONE\n extra\n two\n-three\n+THREE\n four\n",
			stagedDiff: "@@ -1,4 +1,5 @@\n-one\n+ONE\n+extra\n two\n three\n four\n",
		};
		const SECOND: RepoState = {
			files: PART_STAGED,
			index: "one\ntwo\nTHREE\nfour\n",
			unstagedDiff:
				"@@ -1,4 +1,5 @@\n-one\n+ONE\n+extra\n two\n THREE\n four\n",
			stagedDiff: "@@ -1,4 +1,4 @@\n one\n two\n-three\n+THREE\n four\n",
		};
		const BOTH: RepoState = {
			files: [{ path: "app.ts", status: "modified", staged: true }],
			index: FILES.working,
			unstagedDiff: "",
			stagedDiff: BOTH_CHANGES,
		};

		// With `onCommit`, calls it after each commit's layout effects, before
		// the browser could paint it.
		async function openSide(
			name: "Staged" | "Unstaged",
			onCommit?: () => void,
		) {
			const { container } = renderFilesPage(
				[`/files?path=app.ts&staged=${name === "Staged"}`],
				{},
				undefined,
				() => onCommit?.(),
			);
			const view = await waitFor(() => sideView(container, name));
			const verb = name === "Staged" ? "Unstage" : "Stage";
			await waitFor(() => {
				expect(strips(view)).toEqual([
					`${verb} the change at line 1`,
					`${verb} the change at line 4`,
				]);
			});
			const editor = await editorOf(view);
			const cursorLine = () =>
				editor.state.doc.lineAt(editor.state.selection.main.head).number;
			return { view, editor, cursorLine };
		}

		// The button beside a strip's Stage or Unstage, by what it says and
		// what it does.
		function moveOnButton(name: string) {
			const button = screen.getByRole("button", { name });
			expect(button.className).toBe("cm-changeStripNextButton");
			return button;
		}

		test("stages a change, and goes to the next as the change goes", async () => {
			const requests = serveRepo([NOTHING, FIRST], FILES);
			// What each commit draws: how many strips, and the cursor's line.
			const drawn: [number, number][] = [];
			let record = () => {};
			const { view, cursorLine } = await openSide("Unstaged", () => record());
			record = () => {
				drawn.push([
					view.querySelectorAll(".cm-changeStrip").length,
					cursorLine(),
				]);
			};
			// The file opened at its first change.
			expect(cursorLine()).toBe(1);
			expect(
				moveOnButton("Stage and Next: the change at line 1").textContent,
			).toBe("Stage and Next");

			fireEvent.click(moveOnButton("Stage and Next: the change at line 1"));

			await waitFor(() => {
				expect(strips(view)).toEqual(["Stage the change at line 4"]);
			});
			expect(cursorLine()).toBe(4);
			// The commit that drew the change gone moved to the next, so no
			// frame shows one without the other.
			expect(drawn.find(([count]) => count === 1)).toEqual([1, 4]);
			// It stages what the strip's Stage would.
			expect(requests.bodies).toEqual([
				{ path: "app.ts", ranges: [[1, 2]], context: { head: true } },
			]);
		});

		test("goes from the last change to the first, as Next does", async () => {
			serveRepo([NOTHING, SECOND], FILES);
			const { view, editor, cursorLine } = await openSide("Unstaged");
			editor.dispatch({ selection: { anchor: editor.state.doc.line(4).from } });

			fireEvent.click(moveOnButton("Stage and Next: the change at line 4"));

			await waitFor(() => {
				expect(strips(view)).toEqual(["Stage the change at line 1"]);
			});
			expect(cursorLine()).toBe(1);
		});

		test("unstages a change, and goes to the next where the index moved it", async () => {
			const requests = serveRepo([BOTH, SECOND], FILES);
			const { view, editor, cursorLine } = await openSide("Staged");
			expect(
				moveOnButton("Unstage and Next: the change at line 1").textContent,
			).toBe("Unstage and Next");

			fireEvent.click(moveOnButton("Unstage and Next: the change at line 1"));

			await waitFor(() => {
				expect(editor.state.doc.toString()).toBe(SECOND.index);
			});
			expect(strips(view)).toEqual(["Unstage the change at line 3"]);
			expect(cursorLine()).toBe(3);
			expect(
				requests.bodies.map((body) => (body as { ranges: unknown }).ranges),
			).toEqual([[[1, 2]]]);
		});

		test("stays where it was when the stage is refused", async () => {
			serveRepo([NOTHING], FILES);
			const served = globalThis.fetch;
			globalThis.fetch = mock(
				(input: string | URL | Request, init?: RequestInit) =>
					init?.method === "POST"
						? Promise.resolve(
								json({ error: { code: "GIT_ERROR", message: "Refused" } }, 500),
							)
						: served(input, init),
			) as unknown as typeof fetch;
			const { view, cursorLine } = await openSide("Unstaged");

			fireEvent.click(moveOnButton("Stage and Next: the change at line 1"));

			await waitFor(() => {
				expect(screen.getByText("Refused")).toBeTruthy();
				expect(strips(view)).toEqual([
					"Stage the change at line 1",
					"Stage the change at line 4",
				]);
			});
			expect(cursorLine()).toBe(1);
		});
	});

	describe("when the server stops answering", () => {
		const timings = { ...answerTimings };

		beforeEach(() => {
			answerTimings.probeAfterMs = 20;
			answerTimings.probeLimitMs = 20;
		});

		afterEach(() => {
			Object.assign(answerTimings, timings);
		});

		// Leaves every request unanswered while `answering()` is false, as a
		// computer gone to sleep does, though each stops when aborted. While
		// it answers, the status and the file's context, as one request reads
		// it, come from `state()`, and the rest from the fetch set up before.
		// Returns the requests left unanswered, by method and URL.
		function goesSilent(answering: () => boolean, state: () => RepoState) {
			const answer = globalThis.fetch;
			const unanswered: string[] = [];
			globalThis.fetch = mock(
				(input: string | URL | Request, init?: RequestInit) => {
					const url = String(input);
					if (!answering()) {
						unanswered.push(`${init?.method ?? "GET"} ${url}`);
						return new Promise((_resolve, reject) => {
							init?.signal?.addEventListener("abort", () =>
								reject(
									new DOMException("The operation was aborted.", "AbortError"),
								),
							);
						});
					}
					const now = state();
					if (url.includes("/api/git/status")) {
						return Promise.resolve(json({ files: now.files }));
					}
					if (url.includes("/api/git/open")) {
						return Promise.resolve(
							json({
								unstagedDiff: { diff: now.unstagedDiff, truncated: false },
								stagedDiff: { diff: now.stagedDiff, truncated: false },
								index: { content: now.index },
								head: { content: HEAD },
							}),
						);
					}
					return answer(input, init);
				},
			) as unknown as typeof fetch;
			return unanswered;
		}

		// The failure said over the foot of a side's editor, if any.
		function contextFailure(view: HTMLElement) {
			return (
				view.querySelector(".changes-context-failure")?.textContent ?? null
			);
		}

		// Opens the file at a side and waits for its strips.
		async function openAt(staged: boolean, expected: string[]) {
			const rendered = renderFilesPage([`/files?path=app.ts&staged=${staged}`]);
			const view = () =>
				sideView(rendered.container, staged ? "Staged" : "Unstaged");
			await waitFor(() => {
				expect(strips(view())).toEqual(expected);
			});
			return { ...rendered, view };
		}

		async function saidInBanner() {
			await waitFor(() => {
				expect(screen.getByRole("alert").textContent).toContain(
					WRITE_UNANSWERED_MESSAGE,
				);
			});
		}

		test("keeps a side's changes when a stage and the reread after it get no answer, and reads them again from Try again", async () => {
			serveRepo([NONE_STAGED]);
			const { container, view } = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			let answering = false;
			const unanswered = goesSilent(
				() => answering,
				() => NONE_STAGED,
			);

			fireEvent.click(
				screen.getByRole("button", { name: "Stage the change at line 1" }),
			);

			await saidInBanner();
			// The reread that follows gets no answer either: the side keeps
			// the changes it had, greyed out, and says so over the foot of
			// the editor, not in it.
			await waitFor(() => {
				expect(contextFailure(view())).toContain(
					"Couldn't reach the Rift server",
				);
			});
			expect(strips(view())).toEqual([
				"Stage the change at line 1 (greyed out)",
				"Stage the change at line 3 (greyed out)",
			]);
			expect(container.querySelector(".text-file-editor-error")).toBeNull();
			// The reread asks for the list first, and goes no further.
			expect(unanswered[0]).toBe("POST /api/git/stage?repo=test-repo");
			expect(
				unanswered.some((request) => request.includes("/api/git/status")),
			).toBe(true);
			expect(
				unanswered.some((request) => request.includes("/api/git/open?")),
			).toBe(false);

			answering = true;
			fireEvent.click(
				within(view()).getByRole("button", { name: "Try again" }),
			);

			await waitFor(() => {
				expect(strips(view())).toEqual([
					"Stage the change at line 1",
					"Stage the change at line 3",
				]);
			});
			expect(contextFailure(view())).toBeNull();
		});

		test("keeps the staged side's text when an unstage gets no answer, and hands over the index's new text in place from Try again", async () => {
			serveRepo([FIRST_STAGED]);
			const { container, view } = await openAt(true, [
				"Unstage the change at line 1",
			]);
			const editor = view().querySelector(".cm-editor");
			let answering = false;
			// The unstage is made, though its answer never comes.
			goesSilent(
				() => answering,
				() => NONE_STAGED,
			);

			fireEvent.click(
				screen.getByRole("button", { name: "Unstage the change at line 1" }),
			);

			await saidInBanner();
			await waitFor(() => {
				expect(contextFailure(view())).toContain(
					"Couldn't reach the Rift server",
				);
			});
			// The text stays as it was, in the same editor, and nothing on the
			// side is cleared to read it again.
			expect(view().querySelector(".cm-editor") === editor).toBe(true);
			expect((await editorOf(view())).state.doc.toString()).toBe(
				FIRST_STAGED.index,
			);
			expect(view().querySelector(".text-file-editor-message")).toBeNull();
			expect(strips(view())).toEqual([
				"Unstage the change at line 1 (greyed out)",
			]);

			answering = true;
			fireEvent.click(
				within(view()).getByRole("button", { name: "Try again" }),
			);

			// The index's new text, HEAD's now, goes into the same editor.
			await waitFor(async () => {
				expect((await editorOf(view())).state.doc.toString()).toBe(HEAD);
			});
			expect(view().querySelector(".cm-editor") === editor).toBe(true);
			expect(strips(view())).toEqual([]);
			expect(contextFailure(view())).toBeNull();
			expect(container.querySelector(".text-file-editor-error")).toBeNull();
		});

		test("puts away the failure while the page asks before discarding unsaved edits", async () => {
			serveRepo([NONE_STAGED]);
			const { container, view } = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			goesSilent(
				() => false,
				() => NONE_STAGED,
			);
			fireEvent.click(
				screen.getByRole("button", { name: "Stage the change at line 1" }),
			);
			await waitFor(() => {
				expect(contextFailure(view())).not.toBeNull();
			});
			const editor = await editorOf(view());
			act(() => {
				editor.dispatch({ changes: { from: 0, insert: "x" } });
			});

			fireEvent.click(backButton(container));

			await screen.findByText("Discard unsaved changes?");
			expect(contextFailure(view())).toBeNull();

			fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
			await waitFor(() => {
				expect(contextFailure(view())).not.toBeNull();
			});
		});

		test("says the menu's whole-file stage may or may not have been made, and rereads the list and the file's changes", async () => {
			serveRepo([NONE_STAGED]);
			const { container, view } = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			const unanswered = goesSilent(
				() => false,
				() => NONE_STAGED,
			);

			fireEvent.click(await enabledMenuItem(container, "Stage file"));

			await saidInBanner();
			// The file stays open, and the list and the file's changes are
			// read again, which get no answer either.
			await waitFor(() => {
				expect(contextFailure(view())).toContain(
					"Couldn't reach the Rift server",
				);
			});
			expect(unanswered[0]).toBe("POST /api/git/stage?repo=test-repo");
			const reads = unanswered.slice(1);
			expect(reads.some((r) => r.includes("/api/git/status"))).toBe(true);
			expect(screen.getByTestId("location-search").textContent).toBe(
				"?path=app.ts&staged=false",
			);
		});

		test("says in place of the text, and nowhere else, that a file opened while the server doesn't answer couldn't be read", async () => {
			serveRepo([NONE_STAGED]);
			goesSilent(
				() => false,
				() => NONE_STAGED,
			);
			const { container } = renderFilesPage([
				"/files?path=app.ts&staged=false",
			]);

			await waitFor(() => {
				expect(
					container.querySelector(".text-file-editor > .load-failure")
						?.textContent,
				).toContain("Couldn't reach the Rift server");
			});
			expect(screen.queryByRole("alert")).toBeNull();
		});

		// Serves the repo as `state()` has it, as serveRepo does, except that a
		// stage gets no answer, and neither does the server's health until the
		// stage is given up on, as when the computer wakes just after. The
		// reread that follows asks for the status, then the file's context; `hold`
		// can hold back the reread's request for either, which then answers with
		// the repo as it was when asked. Returns the release for what is held.
		function serveWaking(
			state: () => RepoState,
			hold: { status?: boolean; open?: boolean } = {},
		) {
			let awake = false;
			let statusHeld = false;
			const held: (() => void)[] = [];
			// Giving up on the stage wakes the server.
			const unanswered = (init?: RequestInit, wakes = false) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						if (wakes) awake = true;
						reject(
							new DOMException("The operation was aborted.", "AbortError"),
						);
					});
				});
			const holding = (respond: () => Response, init?: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					held.push(() => resolve(respond()));
					init?.signal?.addEventListener("abort", () =>
						reject(
							new DOMException("The operation was aborted.", "AbortError"),
						),
					);
				});
			globalThis.fetch = mock(
				(input: string | URL | Request, init?: RequestInit) => {
					const url = String(input);
					const now = state();
					if (init?.method === "POST") return unanswered(init, true);
					// A save is answered with the repo as it then is.
					if (init?.method === "PUT") {
						return Promise.resolve(
							json({
								mtimeMs: 2,
								files: now.files,
								context: {
									unstagedDiff: { diff: now.unstagedDiff, truncated: false },
								},
							}),
						);
					}
					if (url.includes("/api/health")) {
						return awake
							? Promise.resolve(json({ status: "ok" }))
							: unanswered(init);
					}
					if (url.includes("/api/git/status")) {
						const respond = () => json({ files: now.files });
						if (awake && hold.status && !statusHeld) {
							statusHeld = true;
							return holding(respond, init);
						}
						return Promise.resolve(respond());
					}
					if (url.includes("parts=unstagedDiff%2CstagedDiff")) {
						const respond = () =>
							json({
								unstagedDiff: { diff: now.unstagedDiff, truncated: false },
								stagedDiff: { diff: now.stagedDiff, truncated: false },
								index: { content: now.index },
								head: { content: HEAD },
							});
						return hold.open
							? holding(respond, init)
							: Promise.resolve(respond());
					}
					if (url.includes("/api/git/diff")) {
						return Promise.resolve(
							json({
								diff: url.includes("staged=true")
									? now.stagedDiff
									: now.unstagedDiff,
								truncated: false,
							}),
						);
					}
					if (url.includes("/api/git/base-content")) {
						return Promise.resolve(
							new Response(url.includes("staged=true") ? HEAD : now.index),
						);
					}
					return Promise.resolve(
						new Response(WORKING, { headers: { "x-file-mtime-ms": "1" } }),
					);
				},
			) as unknown as typeof fetch;
			return () => {
				for (const release of held.splice(0)) release();
			};
		}

		// Opens the file at the working tree, and stages its first change, which
		// gets no answer.
		async function stageWithoutAnswer() {
			const opened = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			fireEvent.click(
				screen.getByRole("button", { name: "Stage the change at line 1" }),
			);
			await saidInBanner();
			return opened;
		}

		test("starts afresh when the file opens again after a reread that got no answer", async () => {
			serveRepo([NONE_STAGED]);
			const { container, view } = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			let answering = false;
			goesSilent(
				() => answering,
				() => NONE_STAGED,
			);
			fireEvent.click(
				screen.getByRole("button", { name: "Stage the change at line 1" }),
			);
			await waitFor(() => {
				expect(contextFailure(view())).not.toBeNull();
			});

			answering = true;
			fireEvent.click(backButton(container));
			await waitFor(() => {
				expect(listShown(container)).toBe(true);
			});
			const row = screen
				.getByLabelText("Stage app.ts")
				.closest(".changes-file-row");
			fireEvent.click(row?.querySelector(".changes-file-entry") as Element);

			await waitFor(() => {
				expect(strips(view())).toEqual([
					"Stage the change at line 1",
					"Stage the change at line 3",
				]);
			});
			expect(contextFailure(view())).toBeNull();
		});

		test("holds the whole-file action while the reread is out, and after it gets no answer", async () => {
			serveRepo([NONE_STAGED]);
			const { container, view } = await openAt(false, [
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
			// The menu's action on the whole file.
			const action = () => menuItem(container, "Stage file");
			expect(greyed(action())).toBe(false);
			goesSilent(
				() => false,
				() => NONE_STAGED,
			);

			fireEvent.click(
				screen.getByRole("button", { name: "Stage the change at line 1" }),
			);

			await saidInBanner();
			expect(contextFailure(view())).toBeNull();
			expect(greyed(action())).toBe(true);
			await waitFor(() => {
				expect(contextFailure(view())).not.toBeNull();
			});
			expect(greyed(action())).toBe(true);
		});

		test("takes nothing from a reread that a reload overtook", async () => {
			let state = NONE_STAGED;
			const release = serveWaking(() => state, { open: true });
			const { view } = await stageWithoutAnswer();

			// Someone else stages the first change, and the reload shows it,
			// while the reread's context is still out.
			state = FIRST_STAGED;
			fireEvent.click(
				within(view()).getByRole("button", { name: "More actions" }),
			);
			fireEvent.click(within(view()).getByRole("menuitem", { name: "Reload" }));
			await waitFor(() => {
				expect(strips(view())).toEqual(["Stage the change at line 3"]);
			});

			// The reread answers as the repo was when it asked.
			await act(async () => {
				release();
			});
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(strips(view())).toEqual(["Stage the change at line 3"]);
		});

		test("stops the reread when the file closes, so it puts no older list back", async () => {
			let state = NONE_STAGED;
			const release = serveWaking(() => state, { status: true });
			const { container } = await stageWithoutAnswer();

			state = BOTH_STAGED;
			fireEvent.click(backButton(container));
			await waitFor(() => {
				expect(listShown(container)).toBe(true);
			});
			fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
			await screen.findByLabelText("Unstage app.ts");
			expect(screen.queryByLabelText("Stage app.ts")).toBeNull();

			// The reread's status, held from before the file closed, answers as
			// the repo was then.
			await act(async () => {
				release();
			});
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(screen.getByLabelText("Unstage app.ts")).toBeDefined();
			expect(screen.queryByLabelText("Stage app.ts")).toBeNull();
		});

		test("leaves the repo's changes a save took while the reread was out", async () => {
			// The file as the index has it, saved: nothing changed.
			const CLEAN: RepoState = {
				files: [],
				index: HEAD,
				unstagedDiff: "",
				stagedDiff: "",
			};
			let state = NONE_STAGED;
			const release = serveWaking(() => state, { open: true });
			const { container, view } = await stageWithoutAnswer();

			// While the reread's context is still out, the file is saved back
			// to the index's text, which leaves it unchanged.
			state = CLEAN;
			const editor = await editorOf(view());
			act(() => {
				editor.dispatch({
					changes: { from: 0, to: editor.state.doc.length, insert: HEAD },
				});
			});
			fireEvent.click(
				await within(view()).findByRole("button", { name: "Save" }),
			);
			await waitFor(() => {
				expect(screen.queryByLabelText("Stage app.ts") === null).toBe(true);
			});

			// The reread answers with the status it read before the save.
			await act(async () => {
				release();
			});
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(screen.queryByLabelText("Stage app.ts") === null).toBe(true);
			expect(greyed(menuItem(container, "Stage file"))).toBe(true);
		});

		test("reads git's diff afresh, rather than take the reread's, after a save while the reread was out", async () => {
			// The file saved with its first change alone.
			const SAVED = "ONE\ntwo\nthree\n";
			const FIRST_ONLY: RepoState = {
				files: [{ path: "app.ts", status: "modified", staged: false }],
				index: HEAD,
				unstagedDiff: "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n three\n",
				stagedDiff: "",
			};
			let state = NONE_STAGED;
			const release = serveWaking(() => state, { open: true });
			const { view } = await stageWithoutAnswer();
			const diffReads = () =>
				(
					globalThis.fetch as unknown as { mock: { calls: [string][] } }
				).mock.calls.filter(([url]) => {
					const asked = String(url);
					return (
						asked.includes("/api/git/diff") && asked.includes("staged=false")
					);
				}).length;

			// While the reread's context is still out, the file is saved with
			// its first change alone, which the save's answer gives the diff of.
			state = FIRST_ONLY;
			const editor = await editorOf(view());
			act(() => {
				editor.dispatch({
					changes: { from: 0, to: editor.state.doc.length, insert: SAVED },
				});
			});
			fireEvent.click(
				await within(view()).findByRole("button", { name: "Save" }),
			);
			await waitFor(() => {
				expect(strips(view())).toEqual([
					"Stage the change at line 1 (greyed out)",
				]);
			});
			const readsBefore = diffReads();

			// The reread's context answers with the diff from before the save,
			// which the save outdates, so the side asks git for it again.
			await act(async () => {
				release();
			});
			await waitFor(() => {
				expect(diffReads()).toBeGreaterThan(readsBefore);
			});
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(strips(view())).toEqual(["Stage the change at line 1"]);
		});

		test("holds an untracked file's own whole-file stage while the reread is out", async () => {
			// A new file, which the editor stages whole itself.
			const UNTRACKED: RepoState = {
				files: [{ path: "app.ts", status: "untracked", staged: false }],
				index: "",
				unstagedDiff: "@@ -0,0 +1,3 @@\n+ONE\n+two\n+THREE\n",
				stagedDiff: "",
			};
			serveWaking(() => UNTRACKED, { status: true });
			const { container } = await openAt(false, ["Stage File"]);
			const action = () => menuItem(container, "Stage file");
			expect(greyed(action())).toBe(false);

			fireEvent.click(screen.getByRole("button", { name: "Stage File" }));

			await saidInBanner();
			expect(greyed(action())).toBe(true);
		});

		test("keeps the room under the text once the failure has shown, until the file closes", async () => {
			// The failure's height, which happy-dom doesn't lay out.
			const offsetHeight = Object.getOwnPropertyDescriptor(
				HTMLElement.prototype,
				"offsetHeight",
			);
			Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
				configurable: true,
				get() {
					return (this as HTMLElement).classList.contains(
						"changes-context-failure",
					)
						? 72
						: 0;
				},
			});
			try {
				serveRepo([NONE_STAGED]);
				const { container, view } = await openAt(false, [
					"Stage the change at line 1",
					"Stage the change at line 3",
				]);
				const room = () =>
					(
						view().querySelector(".text-file-editor-surface") as HTMLElement
					).style.getPropertyValue("--editor-foot-inset");
				expect(room()).toBe("0px");
				let answering = false;
				goesSilent(
					() => answering,
					() => NONE_STAGED,
				);
				fireEvent.click(
					screen.getByRole("button", { name: "Stage the change at line 1" }),
				);
				await waitFor(() => {
					expect(contextFailure(view())).not.toBeNull();
				});
				expect(room()).toBe("72px");

				// The failure goes, and the room stays.
				answering = true;
				fireEvent.click(
					within(view()).getByRole("button", { name: "Try again" }),
				);
				await waitFor(() => {
					expect(contextFailure(view())).toBeNull();
				});
				expect(room()).toBe("72px");

				// Until the file closes.
				fireEvent.click(backButton(container));
				await waitFor(() => {
					expect(listShown(container)).toBe(true);
				});
				const row = screen
					.getByLabelText("Stage app.ts")
					.closest(".changes-file-row");
				fireEvent.click(row?.querySelector(".changes-file-entry") as Element);
				await waitFor(() => {
					expect(strips(view()).length).toBe(2);
				});
				expect(room()).toBe("0px");
			} finally {
				if (offsetHeight) {
					Object.defineProperty(
						HTMLElement.prototype,
						"offsetHeight",
						offsetHeight,
					);
				} else {
					delete (HTMLElement.prototype as { offsetHeight?: number })
						.offsetHeight;
				}
			}
		});
	});
});

describe("saving from the editor", () => {
	// A file whose first line is changed in the working tree, and nothing
	// staged.
	const INDEX = "one\ntwo\nthree\n";
	const WORKING = "ONE\ntwo\nthree\n";
	const DIFF = "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n three\n";
	// The file once its third line is changed too, and saved.
	const SAVED = "ONE\ntwo\nTHREE\n";
	const SAVED_DIFF = "@@ -1,3 +1,3 @@\n-one\n+ONE\n two\n-three\n+THREE\n";
	const FILES = [{ path: "app.ts", status: "modified", staged: false }];
	// The repo's changes as the save leaves them, with a file changed
	// elsewhere meanwhile, which only the answer can have told the page of.
	const SAVED_FILES = [
		...FILES,
		{ path: "other.ts", status: "untracked", staged: false },
	];

	// The answer to a save that asked for the file's context.
	function savedAnswer(diff: string, mtimeMs = 2) {
		return json({
			mtimeMs,
			files: SAVED_FILES,
			context: { unstagedDiff: { diff, truncated: false } },
		});
	}

	// Serves the file, answering each save with `answer`. Returns every
	// request, by method and URL, and each save's body.
	function serveFile(answer: (save: number) => Response | Promise<Response>) {
		const requests: string[] = [];
		const saves: unknown[] = [];
		globalThis.fetch = mock(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				requests.push(`${init?.method ?? "GET"} ${url}`);
				if (init?.method === "PUT") {
					saves.push(JSON.parse(String(init.body)));
					return answer(saves.length);
				}
				if (url.includes("/api/git/status")) return json({ files: FILES });
				if (url.includes("/api/git/diff")) {
					return json({ diff: DIFF, truncated: false });
				}
				if (url.includes("/api/git/base-content")) return new Response(INDEX);
				return new Response(WORKING, { headers: { "x-file-mtime-ms": "1" } });
			},
		) as unknown as typeof fetch;
		return Object.assign(requests, { saves });
	}

	// Each request for git's diff, by its `staged` parameter.
	function diffReads(requests: string[]) {
		return requests
			.filter((request) => request.includes("/api/git/diff"))
			.map((request) =>
				new URL(request.split(" ")[1], "http://localhost").searchParams.get(
					"staged",
				),
			);
	}

	// The strips of the side on screen, each by its button's label, greyed
	// out or not.
	function strips(container: HTMLElement) {
		return [
			...container.querySelectorAll(
				".changes-editor-view:not(.changes-editor-view--hidden) .cm-changeStripButton",
			),
		].map(
			(button) =>
				`${button.getAttribute("aria-label")}${greyed(button) ? " (greyed out)" : ""}`,
		);
	}

	async function openFile() {
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await waitFor(() => {
			expect(strips(container)).toEqual(["Stage the change at line 1"]);
		});
		const { EditorView } = await import("@codemirror/view");
		const editor = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!editor) throw new Error("no editor");
		return { container, editor };
	}

	// Changes the third line, as the saved file has it.
	function editThirdLine(editor: import("@codemirror/view").EditorView) {
		act(() => {
			editor.dispatch({ changes: { from: 8, to: 13, insert: "THREE" } });
		});
	}

	async function save(container: HTMLElement) {
		const button = within(editorBar(container)).getByRole("button", {
			name: "Save",
		});
		await waitFor(() => {
			expect(greyed(button)).toBe(false);
		});
		fireEvent.click(button);
	}

	test("saves with one request, and draws the strips and the list from its answer", async () => {
		const requests = serveFile(() => savedAnswer(SAVED_DIFF));
		const { container, editor } = await openFile();
		editThirdLine(editor);
		await waitFor(() => {
			expect(strips(container)).toEqual([
				"Stage the change at line 1 (greyed out)",
			]);
		});
		const before = requests.length;

		await save(container);

		await waitFor(() => {
			expect(strips(container)).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		expect(screen.queryByText("Unsaved changes") === null).toBe(true);
		expect(requests.slice(before)).toEqual([
			"PUT /api/files/content?repo=test-repo&path=app.ts",
		]);
		expect(requests.saves).toEqual([
			{ content: SAVED, expectedMtimeMs: 1, context: {} },
		]);

		// The list shows the repo's changes the save answered with, without
		// asking for them.
		fireEvent.click(backButton(container));
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
		expect(screen.getByLabelText("Stage other.ts")).toBeDefined();
		expect(requests.slice(before)).toEqual([
			"PUT /api/files/content?repo=test-repo&path=app.ts",
		]);
	});

	test("keeps edits typed while the save is out unsaved, with the strips greyed out until they are saved", async () => {
		let finishSave = () => {};
		const requests = serveFile((save) =>
			save === 1
				? new Promise<Response>((resolve) => {
						finishSave = () => resolve(savedAnswer(SAVED_DIFF));
					})
				: savedAnswer(
						"@@ -1,3 +1,4 @@\n-one\n+ONE\n two\n-three\n+THREE\n+four\n",
						3,
					),
		);
		const { container, editor } = await openFile();
		editThirdLine(editor);
		const before = requests.length;

		await save(container);
		await within(editorBar(container)).findByRole("button", {
			name: "Saving...",
		});
		act(() => {
			editor.dispatch({
				changes: { from: editor.state.doc.length, insert: "four\n" },
			});
		});
		await act(async () => {
			finishSave();
		});

		// The answer's diff describes the text saved, not the buffer, so the
		// strips stay as they were, greyed out, while the newer edit waits to
		// be saved.
		await screen.findByText("Unsaved changes");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(strips(container)).toEqual([
			"Stage the change at line 1 (greyed out)",
		]);
		expect(editor.state.doc.toString()).toBe(`${SAVED}four\n`);

		await save(container);

		await waitFor(() => {
			expect(strips(container)).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		expect(requests.slice(before)).toEqual([
			"PUT /api/files/content?repo=test-repo&path=app.ts",
			"PUT /api/files/content?repo=test-repo&path=app.ts",
		]);
		expect(requests.saves).toEqual([
			{ content: SAVED, expectedMtimeMs: 1, context: {} },
			{ content: `${SAVED}four\n`, expectedMtimeMs: 2, context: {} },
		]);
	});

	test("keeps the edits unsaved, and asks for nothing more, when the file has changed on disk", async () => {
		const requests = serveFile(() =>
			json(
				{
					error: {
						code: "FILE_MODIFIED",
						message: "File changed on disk since it was loaded",
					},
				},
				409,
			),
		);
		const { container, editor } = await openFile();
		editThirdLine(editor);
		const before = requests.length;

		await save(container);

		await screen.findByText("File changed on disk since it was loaded");
		expect(screen.getByText("Unsaved changes")).toBeDefined();
		expect(strips(container)).toEqual([
			"Stage the change at line 1 (greyed out)",
		]);
		expect(editor.state.doc.toString()).toBe(SAVED);
		expect(requests.slice(before)).toEqual([
			"PUT /api/files/content?repo=test-repo&path=app.ts",
		]);
	});

	test("reads the file's diff afresh when it opens again after a save", async () => {
		const requests = serveFile(() => savedAnswer(SAVED_DIFF));
		const { container, editor } = await openFile();
		editThirdLine(editor);
		await save(container);
		await waitFor(() => {
			expect(strips(container)).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		fireEvent.click(backButton(container));
		await waitFor(() => {
			expect(listShown(container)).toBe(true);
		});
		const before = requests.length;

		fireEvent.click(
			screen
				.getByLabelText("Stage app.ts")
				.closest(".changes-file-row")
				?.querySelector(".changes-file-entry") as Element,
		);

		// The working tree may have changed outside Rift meanwhile, so the
		// save's diff is not taken again.
		await waitFor(() => {
			expect(diffReads(requests.slice(before))).toEqual(["false"]);
		});
	});

	test("reads the diff and the changes afresh after a save that an unstage overtook", async () => {
		// The first line's change is staged, and the save changes the third.
		const STAGED_FILES = [{ path: "app.ts", status: "modified", staged: true }];
		const UNSTAGED_FILES = FILES;
		let unstaged = false;
		let saved = false;
		let finishSave = () => {};
		const requests: string[] = [];
		globalThis.fetch = mock(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				requests.push(`${init?.method ?? "GET"} ${url}`);
				if (init?.method === "PUT") {
					// The save read the repo before the unstage reached it, so its
					// diff is against the index as it was.
					return new Promise<Response>((resolve) => {
						finishSave = () => {
							saved = true;
							resolve(
								json({
									mtimeMs: 2,
									files: [...STAGED_FILES, ...UNSTAGED_FILES],
									context: {
										unstagedDiff: {
											diff: "@@ -1,3 +1,3 @@\n ONE\n two\n-three\n+THREE\n",
											truncated: false,
										},
									},
								}),
							);
						};
					});
				}
				if (init?.method === "POST") {
					unstaged = true;
					return json({
						files: UNSTAGED_FILES,
						context: {
							unstagedDiff: { diff: DIFF, truncated: false },
							stagedDiff: { diff: "", truncated: false },
							index: { content: INDEX },
						},
					});
				}
				if (url.includes("/api/git/status")) {
					return json({ files: unstaged ? UNSTAGED_FILES : STAGED_FILES });
				}
				if (url.includes("/api/git/diff")) {
					const diff = url.includes("staged=true")
						? DIFF
						: saved
							? SAVED_DIFF
							: "";
					return json({ diff, truncated: false });
				}
				if (url.includes("/api/git/base-content")) {
					return new Response(
						url.includes("staged=true") || unstaged ? INDEX : WORKING,
					);
				}
				return new Response(WORKING, { headers: { "x-file-mtime-ms": "1" } });
			},
		) as unknown as typeof fetch;
		const { container } = renderFilesPage(["/files?path=app.ts&staged=false"]);
		await findEditableEditor(container);
		const { EditorView } = await import("@codemirror/view");
		const editor = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		) as import("@codemirror/view").EditorView;
		editThirdLine(editor);
		await save(container);
		await within(editorBar(container)).findByRole("button", {
			name: "Saving...",
		});

		// The staged side unstages its change while the save is out.
		switchSide(container);
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Unstage the change at line 1",
			}),
		);
		await waitFor(() => {
			expect(unstaged).toBe(true);
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		switchSide(container);
		const before = requests.length;
		await act(async () => {
			finishSave();
		});

		// The save's diff is against the index before the unstage, so the
		// working tree reads git's diff again, against the index as it is.
		await waitFor(() => {
			expect(strips(container)).toEqual([
				"Stage the change at line 1",
				"Stage the change at line 3",
			]);
		});
		expect(diffReads(requests.slice(before))).toEqual(["false"]);
		// So are its changes, which list the change as staged still, so the
		// page reads them again too, and the file has nothing staged.
		expect(requests.slice(before)).toContain(
			"GET /api/git/status?repo=test-repo",
		);
		expect(side(container)).toBe("Unstaged (greyed out)");
	});

	test("draws an untracked file's lines from the save's diff against nothing", async () => {
		const blobs = `${"0".repeat(40)}..${"3".repeat(40)}`;
		const newFile = (...lines: string[]) =>
			[
				"diff --git a/new.txt b/new.txt",
				"new file mode 100644",
				`index ${blobs}`,
				"--- /dev/null",
				"+++ b/new.txt",
				`@@ -0,0 +1,${lines.length} @@`,
				...lines.map((line) => `+${line}`),
				"",
			].join("\n");
		const files = [{ path: "new.txt", status: "untracked", staged: false }];
		const requests: string[] = [];
		const saves: { context?: unknown }[] = [];
		globalThis.fetch = mock(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				requests.push(`${init?.method ?? "GET"} ${url}`);
				if (init?.method === "PUT") {
					saves.push(JSON.parse(String(init.body)));
					return json({
						mtimeMs: 2,
						files,
						context: {
							unstagedDiff: {
								diff: newFile("one", "two"),
								truncated: false,
								exact: true,
							},
						},
					});
				}
				if (url.includes("/api/git/status")) return json({ files });
				if (url.includes("/api/git/diff")) {
					return json({ diff: newFile("one"), truncated: false, exact: true });
				}
				return new Response("one\n", { headers: { "x-file-mtime-ms": "1" } });
			},
		) as unknown as typeof fetch;
		const { container } = renderFilesPage(["/files?path=new.txt&staged=false"]);
		await waitFor(() => {
			expect(strips(container)).toEqual(["Stage File"]);
		});
		const { EditorView } = await import("@codemirror/view");
		const editor = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		) as import("@codemirror/view").EditorView;
		act(() => {
			editor.dispatch({ changes: { from: 4, insert: "two\n" } });
		});
		const before = requests.length;

		await save(container);

		await waitFor(() => {
			expect(screen.queryByText("Unsaved changes") === null).toBe(true);
			expect(strips(container)).toEqual(["Stage File"]);
		});
		expect(
			container.querySelectorAll(
				".changes-editor-view:not(.changes-editor-view--hidden) .cm-changedLine--added",
			).length,
		).toBe(2);
		expect(requests.slice(before)).toEqual([
			"PUT /api/files/content?repo=test-repo&path=new.txt",
		]);
		// It says the file is untracked, so the server reads its diff against
		// nothing alongside the status.
		expect(saves.map((body) => body.context)).toEqual([{ untracked: true }]);
	});
});

// The entry in the tree with this name.
function treeEntry(container: HTMLElement, name: string) {
	const found = [...container.querySelectorAll(".tree-entry")].find(
		(entry) => entry.querySelector(".tree-entry-name")?.textContent === name,
	);
	if (!found) throw new Error(`no ${name} in the tree`);
	return found;
}

describe("the tree of unchanged files", () => {
	// A change in each section, so the tree has some of each to leave out.
	// Git lists a nested repository as its folder.
	const CHANGES: StatusFile[] = [
		{ path: "src/app.ts", status: "modified", staged: true },
		{ path: "notes.txt", status: "modified", staged: false },
		{ path: "data/only.txt", status: "modified", staged: false },
		{ path: "docs/draft.md", status: "untracked", staged: false },
		{ path: "vendor/", status: "untracked", staged: false },
	];
	const FOLDERS: Folders = {
		".": [
			folder("data"),
			folder("docs"),
			folder("src"),
			folder("vendor"),
			file("notes.txt"),
			file("README.md"),
		],
		data: [file("only.txt")],
		docs: [file("draft.md"), file("guide.md")],
		src: [folder("lib"), file("app.ts"), file("util.ts")],
		"src/lib": [file("deep.ts")],
		vendor: [file("lib.js")],
	};

	async function renderTree() {
		mockFetchForChanges(CHANGES, {
			fileContent: { path: "notes.txt", content: "current\n" },
		});
		const result = renderFilesPage(["/files"], {}, FOLDERS);
		await waitFor(() => {
			expect(result.container.querySelector(".tree-entry")).not.toBeNull();
		});
		return result;
	}

	// Opens a folder and waits for what it holds.
	async function openFolder(container: HTMLElement, name: string) {
		fireEvent.click(treeEntry(container, name));
		await waitFor(() => {
			expect(container.querySelector(".tree-loading") === null).toBe(true);
		});
	}

	test("comes after the staged, unstaged and untracked files", async () => {
		const { container } = await renderTree();

		expect(sectionHeaders(container)).toEqual([
			"Staged1",
			"Unstaged2",
			"Untracked2",
			"Unchanged",
		]);
		// The commit box sits under the staged files, and the tree under its
		// own header.
		const list = container.querySelector(".changes-list") as HTMLElement;
		expect(
			[
				...list.querySelectorAll(
					".changes-section-header, .changes-commit, .changes-file-text, .tree-entry-name",
				),
			].map((element) =>
				element.classList.contains("changes-commit")
					? "commit box"
					: element.classList.contains("changes-file-text")
						? rowPath(element)
						: element.textContent,
			),
		).toEqual([
			"Staged1",
			"src/app.ts",
			"commit box",
			"Unstaged2",
			"notes.txt",
			"data/only.txt",
			"Untracked2",
			"docs/draft.md",
			"vendor/",
			"Unchanged",
			"data",
			"docs",
			"src",
			"vendor",
			"README.md",
		]);
	});

	test("leaves out the changed files, but keeps every folder", async () => {
		const { container } = await renderTree();
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"src",
			"vendor",
			"README.md",
		]);

		// Everything in data has changed, and everything in a nested
		// repository is untracked, but both folders stay.
		await openFolder(container, "data");
		await openFolder(container, "docs");
		await openFolder(container, "vendor");
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"guide.md",
			"src",
			"vendor",
			"README.md",
		]);
	});

	test("opens a folder in place, reading it only as it opens", async () => {
		const { container, listed } = await renderTree();
		expect(listed).toEqual(["."]);

		await openFolder(container, "src");
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"src",
			"lib",
			"util.ts",
			"vendor",
			"README.md",
		]);
		await openFolder(container, "lib");
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"src",
			"lib",
			"deep.ts",
			"util.ts",
			"vendor",
			"README.md",
		]);

		// Closing a folder and opening it again shows what was read of it.
		fireEvent.click(treeEntry(container, "src"));
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"src",
			"vendor",
			"README.md",
		]);
		fireEvent.click(treeEntry(container, "src"));
		expect(treeNames(container)).toEqual([
			"data",
			"docs",
			"src",
			"lib",
			"deep.ts",
			"util.ts",
			"vendor",
			"README.md",
		]);
		expect(listed).toEqual([".", "src", "src/lib"]);
	});

	test("opens a changed file into its side, and keeps the tree as it was", async () => {
		const { container } = await renderTree();
		await openFolder(container, "src");

		fireEvent.click(screen.getByText("notes.txt"));
		await findEditableEditor(container);
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=notes.txt&staged=false",
		);

		fireEvent.click(screen.getByRole("button", { name: "Back to file list" }));
		await waitFor(() => {
			expect(treeNames(container)).toEqual([
				"data",
				"docs",
				"src",
				"lib",
				"util.ts",
				"vendor",
				"README.md",
			]);
		});
	});

	test("opens an unchanged file in the editor, to stage once an edit is saved", async () => {
		let files: StatusFile[] = [];
		let saved = false;
		// The status read after the save waits until the test lets it go.
		let answerStatus: (() => void) | null = null;
		const reads = { base: 0, diff: 0 };
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.includes("/api/git/status")) {
					if (!saved) return Promise.resolve(json({ files }));
					return new Promise<Response>((resolve) => {
						answerStatus = () => resolve(json({ files }));
					});
				}
				if (url.includes("/api/git/diff")) {
					reads.diff += 1;
					return Promise.resolve(
						json({
							diff: saved ? "@@ -1 +1 @@\n-hello\n+edited hello\n" : "",
							truncated: false,
						}),
					);
				}
				if (url.includes("/api/git/base-content")) {
					reads.base += 1;
					return Promise.resolve(new Response("hello\n"));
				}
				if (url.includes("/api/files/content")) {
					if (init?.method === "PUT") {
						saved = true;
						files = [{ path: "README.md", status: "modified", staged: false }];
						return Promise.resolve(json({ mtimeMs: 2 }));
					}
					return Promise.resolve(
						new Response("hello\n", { headers: { "x-file-mtime-ms": "1" } }),
					);
				}
				return Promise.resolve(new Response("Not found", { status: 404 }));
			},
		) as unknown as typeof fetch;
		const { container, listed } = renderFilesPage(
			["/files"],
			{},
			{
				".": [file("README.md")],
			},
		);
		await waitFor(() => {
			expect(treeNames(container)).toEqual(["README.md"]);
		});

		fireEvent.click(treeEntry(container, "README.md"));

		await waitFor(() => {
			expect(
				container.querySelector(".cm-content")?.getAttribute("contenteditable"),
			).toBe("true");
			// Its diff is read once its base has arrived, so a save that makes
			// a change has a diff to replace.
			expect(reads).toEqual({ base: 1, diff: 1 });
		});
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=README.md&staged=false",
		);
		expect(side(container)).toBe("Unstaged (greyed out)");
		const stageFile = () => menuItem(container, "Stage file");
		expect(greyed(stageFile())).toBe(true);
		expect(container.querySelector(".cm-changedLine") === null).toBe(true);

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "edited " } });
		});
		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine")).not.toBeNull();
		});
		const save = await screen.findByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});

		// The edit stays marked from the save until the status arrives.
		let leastMarked = Number.POSITIVE_INFINITY;
		const observer = new MutationObserver(() => {
			leastMarked = Math.min(
				leastMarked,
				container.querySelectorAll(".cm-changedLine").length,
			);
		});
		observer.observe(container, {
			childList: true,
			subtree: true,
			attributes: true,
		});
		fireEvent.click(save);

		// git's diff is read alongside the status, so the change can be staged
		// by its strip before the status has answered.
		await waitFor(() => {
			expect(
				container.querySelector('.cm-changeStripButton[aria-disabled="false"]'),
			).not.toBeNull();
		});
		expect(answerStatus).not.toBeNull();

		// Once the status lists the change, the whole file stages too, from
		// the same base, which is not read again.
		await act(async () => {
			answerStatus?.();
		});
		await waitFor(() => {
			expect(greyed(stageFile())).toBe(false);
		});
		observer.disconnect();
		expect(leastMarked).toBeGreaterThan(0);
		expect(reads).toEqual({ base: 1, diff: 2 });
		// A file that became modified was already in its folder's listing.
		expect(listed).toEqual(["."]);
	});

	test("opens an unchanged binary file with only the editor saying why", async () => {
		const refusal = {
			error: { code: "BINARY_FILE", message: "Binary files are not supported" },
		};
		const reads: string[] = [];
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/api/git/status")) {
				return Promise.resolve(json({ files: [] }));
			}
			for (const route of [
				"/api/files/content",
				"/api/git/base-content",
				"/api/git/diff",
			]) {
				if (url.includes(route)) {
					reads.push(route);
					return Promise.resolve(json(refusal, 415));
				}
			}
			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;
		const { container } = renderFilesPage(
			["/files"],
			{},
			{
				".": [file("image.png")],
			},
		);
		await waitFor(() => {
			expect(treeNames(container)).toEqual(["image.png"]);
		});

		fireEvent.click(treeEntry(container, "image.png"));

		await waitFor(() => {
			expect(
				container.querySelector(".text-file-editor-error")?.textContent,
			).toContain("Binary files are not supported");
			expect(reads.sort()).toEqual([
				"/api/files/content",
				"/api/git/base-content",
			]);
		});
		// The base's refusal repeats the content's, so it raises no banner, and
		// without a base there is no diff to read.
		expect(screen.queryByRole("alert") === null).toBe(true);
	});

	test("shows the list once the status and the top folder have both arrived", async () => {
		let answerStatus = () => {};
		const statusRequests: string[] = [];
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/api/git/status")) {
				statusRequests.push(url);
				return new Promise<Response>((resolve) => {
					answerStatus = () => resolve(json({ files: CHANGES }));
				});
			}
			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;
		let answerRoot = (_entries: DirEntry[]) => {};
		const root = new Promise<DirEntry[]>((resolve) => {
			answerRoot = resolve;
		});
		const { container, listed } = renderFilesPage(
			["/files"],
			{},
			{
				".": root,
			},
		);

		// Both are asked for at once, so the list waits on one round trip.
		await waitFor(() => {
			expect(statusRequests.length).toBe(1);
			expect(listed).toEqual(["."]);
		});
		await act(async () => {
			answerStatus();
		});
		expect(container.querySelector(".changes-message")?.textContent).toBe(
			"Loading...",
		);
		expect(sectionHeaders(container)).toEqual([]);

		await act(async () => {
			answerRoot([file("README.md")]);
		});
		await waitFor(() => {
			expect(sectionHeaders(container)).toEqual([
				"Staged1",
				"Unstaged2",
				"Untracked2",
				"Unchanged",
			]);
			expect(treeNames(container)).toEqual(["README.md"]);
		});
	});

	test("reads a folder again when a file joins or leaves the changes from outside", async () => {
		let files: StatusFile[] = [];
		globalThis.fetch = mock((input: string | URL | Request) =>
			Promise.resolve(
				String(input).includes("/api/git/status")
					? json({ files })
					: new Response("Not found", { status: 404 }),
			),
		) as unknown as typeof fetch;
		const folders: Folders = {
			".": [folder("src"), file("gone.txt"), file("README.md")],
			src: [file("a.ts")],
		};
		const { container, listed } = renderFilesPage(["/files"], {}, folders);
		await waitFor(() => {
			expect(treeNames(container)).toEqual(["src", "gone.txt", "README.md"]);
		});
		await openFolder(container, "src");

		// Outside Rift, gone.txt is deleted and fresh.txt is created...
		files = [
			{ path: "gone.txt", status: "deleted", staged: false },
			{ path: "fresh.txt", status: "untracked", staged: false },
		];
		folders["."] = [folder("src"), file("fresh.txt"), file("README.md")];
		// The poll reads the status again when the page comes back into view.
		fireEvent(document, new Event("visibilitychange"));
		await waitFor(() => {
			expect(listed).toEqual([".", "src", "."]);
			expect(treeNames(container)).toEqual(["src", "a.ts", "README.md"]);
		});

		// ...and both are committed, so neither is a change any more.
		files = [];
		fireEvent(document, new Event("visibilitychange"));
		await waitFor(() => {
			expect(listed).toEqual([".", "src", ".", "."]);
			expect(treeNames(container)).toEqual([
				"src",
				"a.ts",
				"fresh.txt",
				"README.md",
			]);
		});
	});

	test("rereads every folder read so far on Refresh, as after a pull", async () => {
		globalThis.fetch = mock((input: string | URL | Request) =>
			Promise.resolve(
				String(input).includes("/api/git/status")
					? json({ files: [] })
					: new Response("Not found", { status: 404 }),
			),
		) as unknown as typeof fetch;
		const folders: Folders = {
			".": [folder("docs"), folder("src"), file("README.md")],
			src: [folder("lib"), file("a.ts")],
			"src/lib": [file("b.ts")],
		};
		const { container, listed } = renderFilesPage(["/files"], {}, folders);
		await waitFor(() => {
			expect(treeNames(container)).toEqual(["docs", "src", "README.md"]);
		});
		await openFolder(container, "src");
		await openFolder(container, "lib");
		// A closed folder whose entries were read is read again too.
		fireEvent.click(treeEntry(container, "lib"));

		// A pull outside Rift adds files, and leaves the status clean.
		folders["."] = [folder("docs"), folder("src"), file("NEWS.md")];
		folders.src = [folder("lib"), file("a.ts"), file("c.ts")];
		folders["src/lib"] = [file("b.ts"), file("d.ts")];
		fireEvent.click(screen.getByLabelText("Refresh"));

		await waitFor(() => {
			expect(treeNames(container)).toEqual([
				"docs",
				"src",
				"lib",
				"a.ts",
				"c.ts",
				"NEWS.md",
			]);
		});
		expect(listed.slice(3).sort()).toEqual([".", "src", "src/lib"]);
		fireEvent.click(treeEntry(container, "lib"));
		expect(treeNames(container)).toEqual([
			"docs",
			"src",
			"lib",
			"b.ts",
			"d.ts",
			"a.ts",
			"c.ts",
			"NEWS.md",
		]);
	});

	test("keeps the list behind an open file, and shows it again as it was", async () => {
		const { container, listed } = await renderTree();
		await openFolder(container, "src");
		const util = treeEntry(container, "util.ts");
		const statusReads = () =>
			(
				globalThis.fetch as unknown as { mock: { calls: [string][] } }
			).mock.calls.filter(([url]) => String(url).includes("/api/git/status"))
				.length;

		fireEvent.click(screen.getByText("notes.txt"));
		await findEditableEditor(container);

		// The list is still there, hidden, and its poll waits.
		const list = container.querySelector(".changes-page") as HTMLElement;
		expect(list.classList.contains("changes-page--hidden")).toBe(true);
		expect(listShown(container)).toBe(false);
		const reads = statusReads();
		fireEvent(document, new Event("visibilitychange"));
		expect(statusReads()).toBe(reads);

		fireEvent.click(screen.getByRole("button", { name: "Back to file list" }));

		// Going back shows the same list, without building or reading it again.
		expect(listShown(container)).toBe(true);
		expect(list.classList.contains("changes-page--hidden")).toBe(false);
		expect(treeEntry(container, "util.ts")).toBe(util);
		expect(listed).toEqual([".", "src"]);
	});
});

describe("a directory without git", () => {
	// Refuses the status as git does outside a repository, and answers a
	// file's content with `content`.
	function mockNotGit(content: Response = new Response("Hello, world!\n")) {
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/api/git/status")) {
				return Promise.resolve(
					json(
						{
							error: {
								code: "NOT_GIT_REPO",
								message: "The working directory is not a git repository",
							},
						},
						400,
					),
				);
			}
			if (url.includes("/api/files/content")) {
				return Promise.resolve(content.clone());
			}
			return Promise.resolve(new Response("Not found", { status: 404 }));
		}) as unknown as typeof fetch;
	}

	async function openFile(container: HTMLElement, name: string) {
		await waitFor(() => {
			expect(treeNames(container)).toContain(name);
		});
		fireEvent.click(treeEntry(container, name));
	}

	test("says so when the directory is empty", async () => {
		mockNotGit();
		const { container } = renderFilesPage();

		await waitFor(() => {
			expect(container.querySelector(".changes-message")?.textContent).toBe(
				"No files found",
			);
		});
	});

	test("says so when the directory holds more than it lists", async () => {
		mockNotGit();
		const { container } = renderFilesPage(
			["/files"],
			{},
			{
				".": { entries: [file("file.txt")], truncated: true },
			},
		);

		await waitFor(() => {
			expect(
				container.querySelector(".files-truncated")?.textContent,
			).toContain("more than 1,000");
		});
	});

	test("opens a file in the editor alone, with a bar that names no side", async () => {
		mockNotGit();
		const { container } = renderFilesPage(
			["/files"],
			{},
			{
				".": [file("hello.txt")],
			},
		);

		await openFile(container, "hello.txt");

		await waitFor(() => {
			expect(container.querySelector(".file-viewer")).not.toBeNull();
		});
		expect(screen.getByTestId("location-search").textContent).toBe(
			"?path=hello.txt",
		);
		const viewer = container.querySelector(".file-viewer") as HTMLElement;
		expect(viewer.querySelector("header")).toBeNull();
		expect(within(viewer).queryByRole("tablist")).toBeNull();
		expect(
			barContents(viewer.querySelector(".text-file-editor-bar") as Element),
		).toEqual(["Back to file tree", "hello.txt", "Save", "More actions"]);
		expect(viewer.querySelector(".text-file-editor-name-side")).toBeNull();
	});

	test("says why a file cannot be opened", async () => {
		for (const { name, status, error } of [
			{
				name: "image.bin",
				status: 415,
				error: {
					code: "BINARY_FILE",
					message: "Binary files are not supported",
				},
			},
			{
				name: "huge.log",
				status: 413,
				error: {
					code: "FILE_TOO_LARGE",
					message: "File exceeds maximum size of 1 MB",
				},
			},
		]) {
			mockNotGit(json({ error }, status));
			const { container } = renderFilesPage(
				["/files"],
				{},
				{
					".": [file(name)],
				},
			);

			await openFile(container, name);

			await waitFor(() => {
				expect(
					container.querySelector(".text-file-editor-error")?.textContent,
				).toContain(error.message);
			});
			cleanup();
		}
	});

	test("goes back to the tree with the file's folder open", async () => {
		mockNotGit();
		const { container, listed } = renderFilesPage(
			["/files", "/files?path=src/a.ts"],
			{},
			{ ".": [folder("src"), file("README.md")], src: [file("a.ts")] },
		);
		await waitFor(() => {
			expect(container.querySelector(".file-viewer")).not.toBeNull();
			expect(listed).toEqual(["."]);
		});

		fireEvent.click(screen.getByRole("button", { name: "Back to file tree" }));

		await waitFor(() => {
			expect(treeNames(container)).toEqual(["src", "a.ts", "README.md"]);
		});
		expect(screen.getByTestId("location-search").textContent).toBe("");
	});
});

describe("when the server doesn't answer", () => {
	const timings = { ...answerTimings };
	const MODIFIED: StatusFile[] = [
		{ path: "app.ts", status: "modified", staged: false },
	];

	beforeEach(() => {
		answerTimings.probeAfterMs = 20;
		answerTimings.probeLimitMs = 20;
	});

	afterEach(() => {
		Object.assign(answerTimings, timings);
	});

	// A request that is never answered, as one to a computer that has gone
	// to sleep, though it stops when aborted, as fetch does.
	function unanswered(init?: RequestInit): Promise<Response> {
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () =>
				reject(new DOMException("The operation was aborted.", "AbortError")),
			);
		});
	}

	/**
	 * Answers the status with `files` while `answering()` holds, and
	 * otherwise leaves it and every write and health check unanswered.
	 * Counts the status reads.
	 */
	function mockServer(answering: () => boolean) {
		const reads = { status: 0 };
		globalThis.fetch = mock(
			(input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/api/git/status")) {
					reads.status += 1;
					return answering()
						? Promise.resolve(json({ files: MODIFIED }))
						: unanswered(init);
				}
				return unanswered(init);
			},
		) as unknown as typeof fetch;
		return reads;
	}

	test("says in place of the list that the server couldn't be reached, and loads it from Try again", async () => {
		let answering = false;
		mockServer(() => answering);
		renderFilesPage();

		await screen.findByText("Couldn't reach the Rift server");
		expect(
			screen.getByText(
				"The computer running Rift may be asleep or off the tailnet",
			),
		).toBeDefined();
		expect(screen.queryByText("Loading...")).toBeNull();
		expect(screen.queryByText("Working tree clean")).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));

		await screen.findByText("app.ts");
		expect(screen.queryByText("Couldn't reach the Rift server")).toBeNull();
	});

	// The poll reads the list every 3 seconds, so these wait for it.
	const POLL_WAIT = { timeout: 5000 };

	test("brings the list back with its poll once the server answers again, with no tap", async () => {
		let answering = false;
		mockServer(() => answering);
		renderFilesPage();
		await screen.findByText("Couldn't reach the Rift server");

		answering = true;

		await screen.findByText("app.ts", {}, POLL_WAIT);
		expect(screen.queryByText("Couldn't reach the Rift server")).toBeNull();
	}, 10000);

	test("gives up on a status whose body stops arriving, and the poll then brings the list back", async () => {
		// The first status's headers come, then half its body, then nothing,
		// as from a computer that goes to sleep mid-answer, though the server
		// goes on answering its health.
		let stalls = true;
		const reads = { status: 0 };
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);
			if (!url.includes("/api/git/status")) {
				return Promise.resolve(json({ status: "ok" }));
			}
			reads.status += 1;
			if (!stalls) return Promise.resolve(json({ files: MODIFIED }));
			const body = JSON.stringify({ files: MODIFIED });
			return Promise.resolve(
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(body.slice(0, body.length >> 1)),
							);
						},
					}),
					{ headers: { "Server-Timing": "app;dur=1.0" } },
				),
			);
		}) as unknown as typeof fetch;
		renderFilesPage();

		await screen.findByText("Couldn't reach the Rift server");
		expect(screen.queryByText("Loading...")).toBeNull();

		// The poll is not held up behind the read that stalled.
		stalls = false;
		await screen.findByText("app.ts", {}, POLL_WAIT);
		expect(reads.status).toBe(2);
	}, 10000);

	test("says the list couldn't be loaded, not that the tree is clean, when the server refuses it", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(
				json({ error: { code: "GIT_ERROR", message: "git failed" } }, 500),
			),
		) as unknown as typeof fetch;
		renderFilesPage();

		await screen.findByText("Couldn't load files");
		expect(screen.queryByText("Working tree clean")).toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("git failed");
	});

	test("keeps the list as last read while the server doesn't answer, and says so in place of the refresh time", async () => {
		let answering = true;
		mockServer(() => answering);
		const { container } = renderFilesPage();
		await screen.findByText("app.ts");

		answering = false;
		fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

		await screen.findByText("Couldn't reach the Rift server");
		expect(screen.getByText("app.ts")).toBeDefined();
		expect(
			container.querySelector(".changes-refresh-button--spinning"),
		).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
		await screen.findByText(/Last refreshed/);
	});

	test("says a stage may or may not have been made when it gets no answer, and reads the list afresh", async () => {
		const reads = mockServer(() => true);
		renderFilesPage(["/files"], { writesAllowed: true });
		const stage = await screen.findByRole("button", { name: "Stage app.ts" });
		const before = reads.status;

		fireEvent.click(stage);

		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toContain(
				WRITE_UNANSWERED_MESSAGE,
			);
		});
		await waitFor(() => {
			expect(reads.status).toBe(before + 1);
		});
		expect(
			screen
				.getByRole("button", { name: "Stage app.ts" })
				.hasAttribute("disabled"),
		).toBe(false);
	});
});
