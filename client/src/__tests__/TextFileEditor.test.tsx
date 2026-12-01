import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBannerProvider } from "../components/ErrorBanner.tsx";
import {
	CONTEXT_WAIT_MS,
	getChangeRegions,
	getEditorChangeDecorations,
	getLineChanges,
	getWordMarks,
	TextFileEditor as Editor,
	WRITES_UNKNOWN_LABEL,
} from "../components/TextFileEditor.tsx";
import { clearDraft, hashText, readDraft, writeDraft } from "../drafts.ts";
import {
	answerTimings,
	SERVER_UNREACHABLE_MESSAGE,
	WRITE_UNANSWERED_MESSAGE,
} from "../serverFetch.ts";
import { GIT_DIFF_CASES } from "./gitDiffCases.ts";

// git's diff for "a\nb\nc\n" becoming "a\nB\nc\n".
const B_MODIFIED_DIFF = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";
// The same diff with its headers, as `git diff --full-index` prints it.
const B_MODIFIED_BLOBS = `${"1".repeat(40)}..${"2".repeat(40)}`;
const B_MODIFIED_DIFF_WITH_BLOBS = `diff --git a/notes.txt b/notes.txt\nindex ${B_MODIFIED_BLOBS} 100644\n--- a/notes.txt\n+++ b/notes.txt\n${B_MODIFIED_DIFF}`;

// git's diff of a new file against nothing, as `git diff --no-index` prints
// it for an untracked file and `git diff --cached` for a staged one.
const NEW_FILE_BLOBS = `${"0".repeat(40)}..${"3".repeat(40)}`;
function newFileDiff(...hunk: string[]): string {
	return [
		"diff --git a/notes.txt b/notes.txt",
		"new file mode 100644",
		`index ${NEW_FILE_BLOBS}`,
		"--- /dev/null",
		"+++ b/notes.txt",
		...hunk,
		"",
	].join("\n");
}
const NEW_FILE = {
	file: "one\ntwo\nthree\n",
	comparison: "",
	diff: newFileDiff("@@ -0,0 +1,3 @@", "+one", "+two", "+three"),
};

function gitCase(name: string) {
	const found = GIT_DIFF_CASES.find((candidate) => candidate.name === name);
	if (!found) throw new Error(`no case named ${name}`);
	return found;
}

// Each editor here opens as one side of a changed file, as the Files page
// opens it, with a bar that names the side and moves between changes, unless
// a test gives otherSide itself.
function TextFileEditor(props: Parameters<typeof Editor>[0]) {
	return <Editor otherSide={{ available: false, show: () => {} }} {...props} />;
}

// Calls onLayout as each of its renders is laid out, after the editor's own
// layout effects and before the browser paints.
function Painted({
	children,
	onLayout,
}: {
	children: ReactNode;
	onLayout: () => void;
}) {
	useLayoutEffect(() => {
		onLayout();
	});
	return children;
}

type View = import("@codemirror/view").EditorView;

// Selects the whole of the given lines, as a drag across them would. A bare
// cursor selects nothing to stage or unstage.
function selectLines(view: View, first: number, last = first) {
	act(() => {
		view.dispatch({
			selection: {
				anchor: view.state.doc.line(first).from,
				head: view.state.doc.line(last).to,
			},
		});
	});
}

// The bar's contents in order: each control named by its label or its text,
// and the file's name by the name alone.
function barButtons(container: HTMLElement) {
	const bar = container.querySelector(".text-file-editor-bar");
	if (!bar) throw new Error("no bar");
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

function barStatus(container: HTMLElement) {
	return container.querySelector(".text-file-editor-status")?.textContent;
}

function pickTargets(container: HTMLElement) {
	return [...container.querySelectorAll<HTMLElement>(".cm-pickTarget")].map(
		(target) => [
			target.classList.contains("cm-pickTarget--deletion")
				? "deletion"
				: "line",
			Number(target.dataset.pickLine),
			target.textContent,
		],
	);
}

async function tap(
	container: HTMLElement,
	line: number,
	kind: "line" | "deletion" = "line",
) {
	const target = await waitFor(() => {
		const found = container.querySelector<HTMLElement>(
			`.cm-pickTarget--${kind}[data-pick-line="${line}"]`,
		);
		if (!found) throw new Error(`no ${kind} pick target for line ${line}`);
		return found;
	});
	act(() => {
		fireEvent.click(target);
	});
}

// Whether a control in the bar is greyed out. The bar marks such a control
// rather than disabling it, so a tap on it still takes focus from the editor.
function greyed(element: Element) {
	return element.getAttribute("aria-disabled") === "true";
}

async function enabledButton(name: string) {
	const button = await screen.findByRole("button", { name });
	await waitFor(() => {
		expect(greyed(button)).toBe(false);
	});
	return button;
}

// Opens the bar's menu, unless it is open already, and waits for the item
// named to be on offer in it.
async function enabledMenuItem(name: string) {
	if (screen.queryByRole("menu") === null) {
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
	}
	const item = await screen.findByRole("menuitem", { name });
	await waitFor(() => {
		expect(greyed(item)).toBe(false);
	});
	return item;
}

// Presses each of the editor's tap targets while the editor has focus and
// lines 1 and 2 selected, and reports whether the press was swallowed, and
// whether the editor kept its focus and its selection.
function pressesInEditor(view: View, targets: Record<string, Element>) {
	return Object.entries(targets).map(([name, target]) => {
		act(() => view.focus());
		selectLines(view, 1, 2);
		const selection = view.state.selection;
		// fireEvent returns false when a handler prevented the default.
		const swallowed = !fireEvent.mouseDown(target);
		return {
			name,
			swallowed,
			focused: document.activeElement === view.contentDOM,
			selectionKept: view.state.selection.eq(selection),
		};
	});
}

// Chrome on Android takes the on-screen keyboard's height out of the page's,
// which the tests stand in for by shortening the window.
const pageHeight = window.innerHeight;
function setPageHeight(height: number) {
	act(() => {
		(window as { innerHeight: number }).innerHeight = height;
		window.dispatchEvent(new Event("resize"));
	});
}
const raiseKeyboard = () => setPageHeight(pageHeight - 336);
const lowerKeyboard = () => setPageHeight(pageHeight);

// An editor closed with unsaved edits keeps them as a draft in local storage,
// which a later test opening the same file would be offered. This runs after
// each block's own cleanup, which closes the editors.
afterEach(() => {
	globalThis.localStorage.clear();
});

// A test that raises the keyboard leaves it down for the next.
afterEach(lowerKeyboard);

describe("getEditorChangeDecorations", () => {
	test("removes a prior addition when the editor returns to the git baseline", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "line 1\n",
			loadedContent: "line 1\nadded line\n",
			comparisonContent: "line 1\n",
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([]);
	});

	test("returns no decorations when no diff context is provided", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "line 1\n",
			loadedContent: "line 1\nadded line\n",
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([]);
	});

	test("falls back to the loaded file when no git baseline is available", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "line 1\n",
			loadedContent: "line 1\nadded line\n",
			changeType: "modified",
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([
			{
				anchorIndex: 1,
				added: 0,
				lines: ["added line"],
			},
		]);
	});

	test("ignores the line endings of the file on disk", () => {
		const lines = ["line 1", "line 2", "line 3"];

		const decorations = getEditorChangeDecorations({
			currentContent: lines.join("\n"),
			loadedContent: lines.join("\r\n"),
			changeType: "modified",
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([]);
	});

	test("ignores the line endings of the git baseline", () => {
		const lines = ["line 1", "line 2", "line 3"];

		const decorations = getEditorChangeDecorations({
			currentContent: lines.join("\n"),
			loadedContent: lines.join("\n"),
			comparisonContent: lines.join("\r\n"),
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([]);
	});

	test("marks every line of a new file as added, and none as deleted", () => {
		// Split into lines, the empty comparison would be one empty line, which
		// would show as deleted above a file without a final newline, or match a
		// new empty line and leave it unmarked.
		for (const [current, added] of [
			["a\nb", [1, 2]],
			["\nb\n", [1, 2]],
			["a\n\nb", [1, 2, 3]],
			["a\n", [1]],
			["", []],
		] as const) {
			const decorations = getEditorChangeDecorations({
				currentContent: current,
				loadedContent: current,
				comparisonContent: "",
				changeType: "untracked",
			});

			expect({ current, ...decorations }).toEqual({
				current,
				lineHighlights: added.map((lineNumber) => ({
					kind: "added",
					lineNumber,
				})),
				deletedChunks: [],
				matchesGitDiff: false,
			});
		}
	});

	test("marks every line of a deleted file as removed", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "line 1\nline 2",
			loadedContent: "line 1\nline 2",
			changeType: "deleted",
		});

		expect(decorations.lineHighlights).toEqual([
			{ kind: "deleted", lineNumber: 1 },
			{ kind: "deleted", lineNumber: 2 },
		]);
		expect(decorations.deletedChunks).toEqual([]);
	});

	test("leaves the empty line after a deleted file's final newline unmarked", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "line 1\nline 2\n",
			loadedContent: "line 1\nline 2\n",
			changeType: "deleted",
		});

		expect(decorations.lineHighlights).toEqual([
			{ kind: "deleted", lineNumber: 1 },
			{ kind: "deleted", lineNumber: 2 },
		]);
	});

	test("reads changed lines that begin with dashes or pluses from git's diff", () => {
		const content = "a\n++i;\nb\n";

		const decorations = getEditorChangeDecorations({
			currentContent: content,
			loadedContent: content,
			changeType: "modified",
			changeDiff: [
				"--- a/f.c",
				"+++ b/f.c",
				"@@ -1,3 +1,3 @@",
				" a",
				"--- note",
				"+++i;",
				" b",
				"",
			].join("\n"),
		});

		expect(decorations.lineHighlights).toEqual([
			{ kind: "added", lineNumber: 2 },
		]);
		expect(decorations.deletedChunks).toEqual([
			{ anchorIndex: 1, added: 1, lines: ["-- note"] },
		]);
	});

	test("anchors the deletions of an emptied file to line 1", () => {
		const decorations = getEditorChangeDecorations({
			currentContent: "",
			loadedContent: "",
			changeType: "modified",
			changeDiff: "--- a/f\n+++ b/f\n@@ -1,2 +0,0 @@\n-a\n-b\n",
		});

		expect(decorations.lineHighlights).toEqual([]);
		expect(decorations.deletedChunks).toEqual([
			{ anchorIndex: 0, added: 0, lines: ["a", "b"] },
		]);
	});

	test("marks only the edited lines when two edits sit far apart", () => {
		const baseline = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
		const edited = baseline.slice();
		edited[100] = "line 100 changed";
		edited[1500] = "line 1500 changed";

		const decorations = getEditorChangeDecorations({
			currentContent: edited.join("\n"),
			loadedContent: baseline.join("\n"),
			comparisonContent: baseline.join("\n"),
		});

		expect(decorations.lineHighlights).toEqual([
			{ kind: "added", lineNumber: 101 },
			{ kind: "added", lineNumber: 1501 },
		]);
		expect(decorations.deletedChunks).toEqual([
			{ anchorIndex: 100, added: 1, lines: ["line 100"] },
			{ anchorIndex: 1500, added: 1, lines: ["line 1500"] },
		]);
	});

	test("anchors a run's deletion at its first line, as git does", () => {
		// The editor's diff lists this run as two insertions and then the deletion.
		const decorations = getEditorChangeDecorations({
			currentContent: "f\nR\nn\n}",
			loadedContent: "f\nR\nn\n}",
			comparisonContent: "f\nr\n}",
		});

		expect(decorations.lineHighlights).toEqual([
			{ kind: "added", lineNumber: 2 },
			{ kind: "added", lineNumber: 3 },
		]);
		expect(decorations.deletedChunks).toEqual([
			{ anchorIndex: 1, added: 2, lines: ["r"] },
		]);
	});

	describe("with git's diff", () => {
		// git deletes c() whole, just above d(). The editor's own diff, left to
		// itself, deletes from b()'s closing brace to the middle of c().
		const GIT_PLACEMENT = {
			anchorIndex: 5,
			added: 0,
			lines: ["c() {", "\ts", "}", ""],
		};

		test("follows git's placement when its diff describes the buffer", () => {
			const { base, current, diff } = gitCase(
				"a block deleted from between two similar ones",
			);

			const decorations = getEditorChangeDecorations({
				currentContent: current,
				loadedContent: current,
				comparisonContent: base,
				changeDiff: diff,
			});

			expect(decorations.matchesGitDiff).toBe(true);
			expect(decorations.lineHighlights).toEqual([
				{ kind: "added", lineNumber: 2 },
			]);
			expect(decorations.deletedChunks).toEqual([GIT_PLACEMENT]);
		});

		test("matches git's diff of a file that starts with a byte order mark", () => {
			// Reading the file as text drops the mark, but git's diff, which
			// arrives inside JSON, keeps it after the prefix of each line 1.
			const decorations = getEditorChangeDecorations({
				currentContent: "Title\nb\nC\n",
				loadedContent: "Title\nb\nC\n",
				comparisonContent: "title\nb\nc\n",
				changeDiff: [
					"--- a/f",
					"+++ b/f",
					"@@ -1,3 +1,3 @@",
					"-\uFEFFtitle",
					"+\uFEFFTitle",
					" b",
					"-c",
					"+C",
					"",
				].join("\n"),
			});

			expect(decorations.matchesGitDiff).toBe(true);
			expect(decorations.lineHighlights).toEqual([
				{ kind: "added", lineNumber: 1 },
				{ kind: "added", lineNumber: 3 },
			]);
			expect(decorations.deletedChunks).toEqual([
				{ anchorIndex: 0, added: 1, lines: ["title"] },
				{ anchorIndex: 2, added: 1, lines: ["c"] },
			]);
		});

		test("keeps a byte order mark that starts a later line", () => {
			// Only a mark at the start of the file is dropped on reading; one that
			// starts a later line is content, and stays in the buffer.
			const decorations = getEditorChangeDecorations({
				currentContent: "a\n\uFEFFB\n",
				loadedContent: "a\n\uFEFFB\n",
				comparisonContent: "a\n\uFEFFb\n",
				changeDiff: [
					"--- a/f",
					"+++ b/f",
					"@@ -1,2 +1,2 @@",
					" a",
					"-\uFEFFb",
					"+\uFEFFB",
					"",
				].join("\n"),
			});

			expect(decorations.matchesGitDiff).toBe(true);
			expect(decorations.lineHighlights).toEqual([
				{ kind: "added", lineNumber: 2 },
			]);
		});

		test("follows git's placement in a file without a final newline", () => {
			const { base, current, diff } = gitCase(
				"a block deleted near the end of a file without a final newline",
			);

			const decorations = getEditorChangeDecorations({
				currentContent: current,
				loadedContent: current,
				comparisonContent: base,
				changeDiff: diff,
			});

			expect(decorations.deletedChunks).toEqual([GIT_PLACEMENT]);
		});

		test("follows git's diff of a new file without a final newline", () => {
			const decorations = getEditorChangeDecorations({
				currentContent: "a\nb",
				loadedContent: "a\nb",
				comparisonContent: "",
				changeType: "untracked",
				changeDiff: newFileDiff(
					"@@ -0,0 +1,2 @@",
					"+a",
					"+b",
					"\\ No newline at end of file",
				),
			});

			expect(decorations).toEqual({
				lineHighlights: [
					{ kind: "added", lineNumber: 1 },
					{ kind: "added", lineNumber: 2 },
				],
				deletedChunks: [],
				matchesGitDiff: true,
			});
		});

		test("falls back to its own diff once the buffer moves on", () => {
			const { base, current, diff } = gitCase(
				"a block deleted from between two similar ones",
			);

			const decorations = getEditorChangeDecorations({
				currentContent: `${current}e\n`,
				loadedContent: current,
				comparisonContent: base,
				changeDiff: diff,
			});

			// The new last line is something only the editor's diff knows about,
			// and its line numbers are not the ones staging would act on.
			expect(decorations.matchesGitDiff).toBe(false);
			expect(decorations.lineHighlights).toContainEqual({
				kind: "added",
				lineNumber: 8,
			});
		});
	});
});

describe("getChangeRegions", () => {
	test("merges adjacent changed lines and splits on a gap", () => {
		const regions = getChangeRegions(
			{
				lineHighlights: [
					{ kind: "added", lineNumber: 2 },
					{ kind: "added", lineNumber: 3 },
					{ kind: "added", lineNumber: 7 },
				],
				deletedChunks: [],
			},
			10,
		);

		expect(regions).toEqual([
			{ start: 2, end: 3 },
			{ start: 7, end: 7 },
		]);
	});

	test("treats a deletion beside an addition as one region", () => {
		const regions = getChangeRegions(
			{
				lineHighlights: [{ kind: "added", lineNumber: 4 }],
				deletedChunks: [{ anchorIndex: 3, added: 1, lines: ["old"] }],
			},
			10,
		);

		expect(regions).toEqual([{ start: 4, end: 4 }]);
	});

	test("anchors a pure deletion at the following line", () => {
		const regions = getChangeRegions(
			{
				lineHighlights: [],
				deletedChunks: [{ anchorIndex: 4, added: 0, lines: ["gone"] }],
			},
			10,
		);

		expect(regions).toEqual([{ start: 5, end: 5 }]);
	});

	test("joins a deletion to an addition just below its unchanged anchor", () => {
		const regions = getChangeRegions(
			{
				lineHighlights: [{ kind: "added", lineNumber: 5 }],
				deletedChunks: [{ anchorIndex: 3, added: 0, lines: ["gone"] }],
			},
			10,
		);

		expect(regions).toEqual([{ start: 4, end: 5 }]);
	});
});

describe("getWordMarks", () => {
	// Indexed by line number, so line 1 is "the quick red fox".
	const lines = ["", "the quick red fox", "two", "lines", "same"];
	const lineText = (lineNumber: number) => lines[lineNumber];

	test("pairs a changed line with the line it replaced", () => {
		const chunk = { anchorIndex: 0, added: 1, lines: ["the quick brown fox"] };
		const marks = getWordMarks(
			{
				lineHighlights: [{ kind: "added", lineNumber: 1 }],
				deletedChunks: [chunk],
			},
			lineText,
		);

		expect([...marks.added]).toEqual([[1, [[10, 13]]]]);
		expect(marks.deleted.get(chunk)).toEqual([[[10, 15]]]);
	});

	test("pairs the lines of a multi-line replacement in order", () => {
		const chunk = { anchorIndex: 1, added: 2, lines: ["one", "lines"] };
		const marks = getWordMarks(
			{
				lineHighlights: [
					{ kind: "added", lineNumber: 2 },
					{ kind: "added", lineNumber: 3 },
				],
				deletedChunks: [chunk],
			},
			lineText,
		);

		// "one" and "two" share nothing, so that pair is left unmarked, and
		// "lines" is unchanged, so it has nothing to mark.
		expect(marks.deleted.get(chunk)).toEqual([null, []]);
		expect(marks.added.has(2)).toBe(false);
		expect(marks.added.get(3)).toEqual([]);
	});

	test("leaves a change that adds more lines than it removes unmarked", () => {
		const chunk = { anchorIndex: 1, added: 2, lines: ["one"] };
		const marks = getWordMarks(
			{
				lineHighlights: [
					{ kind: "added", lineNumber: 2 },
					{ kind: "added", lineNumber: 3 },
				],
				deletedChunks: [chunk],
			},
			lineText,
		);

		expect(marks.added.size).toBe(0);
		expect(marks.deleted.size).toBe(0);
	});
});

describe("change navigation", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderWithChanges() {
		globalThis.fetch = (async () =>
			new Response("a\nB\nc\nD\ne\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\nd\ne\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		await enabledButton("Next change");

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	function selectedLine(view: import("@codemirror/view").EditorView) {
		return view.state.doc.lineAt(view.state.selection.main.head).number;
	}

	test("opens at the first change, and Next and Previous cycle through the changes", async () => {
		const view = await renderWithChanges();

		const next = screen.getByRole("button", { name: "Next change" });
		const previous = screen.getByRole("button", { name: "Previous change" });

		await waitFor(() => {
			expect(selectedLine(view)).toBe(2);
		});

		fireEvent.click(next);
		expect(selectedLine(view)).toBe(4);

		// Past the last change, Next wraps to the first.
		fireEvent.click(next);
		expect(selectedLine(view)).toBe(2);

		// Before the first, Previous wraps to the last.
		fireEvent.click(previous);
		expect(selectedLine(view)).toBe(4);

		fireEvent.click(previous);
		expect(selectedLine(view)).toBe(2);
	});

	// The comparison arrives after the file, as it does from the server.
	async function renderWithLateComparison() {
		globalThis.fetch = (async () =>
			new Response("a\nB\nc\nD\ne\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const props = { filePath: "notes.txt", repo: "test-repo" };
		const { container, rerender } = render(<TextFileEditor {...props} />);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		const addComparison = () =>
			rerender(
				<TextFileEditor {...props} comparisonContent={"a\nb\nc\nd\ne\n"} />,
			);
		return { view, addComparison };
	}

	test("opens at the first change once the comparison arrives", async () => {
		const { view, addComparison } = await renderWithLateComparison();
		expect(selectedLine(view)).toBe(1);

		addComparison();

		await waitFor(() => {
			expect(selectedLine(view)).toBe(2);
		});
	});

	describe("while the change context loads", () => {
		const COMPARISON = "a\nb\nc\nd\ne\n";
		const DIFF = "@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n-d\n+D\n e\n";
		const props = {
			filePath: "notes.txt",
			repo: "test-repo",
			changeType: "modified" as const,
			onStaged: () => {},
		};

		async function renderLoading(context: { comparisonContent?: string } = {}) {
			globalThis.fetch = (async () =>
				new Response("a\nB\nc\nD\ne\n", {
					headers: { "x-file-mtime-ms": "1" },
				})) as unknown as typeof fetch;
			// What the editor shows in each frame the page renders.
			const frames: {
				waiting: boolean;
				strips: number;
				line: number | null;
			}[] = [];
			let view: View | null = null;
			// Read from the document, which holds this editor alone, since the
			// first frame is laid out before render returns its container.
			const waiting = () =>
				document
					.querySelector(".text-file-editor-surface")
					?.classList.contains("text-file-editor-surface--waiting") ?? false;
			const note = () =>
				frames.push({
					waiting: waiting(),
					strips: document.querySelectorAll(".cm-changeStrip").length,
					line: view && selectedLine(view),
				});
			const { container, rerender, unmount } = render(
				<Painted onLayout={note}>
					<TextFileEditor {...props} {...context} changeDiffLoading />
				</Painted>,
			);
			await waitFor(() => {
				expect(container.querySelector(".cm-content")).not.toBeNull();
			});
			const { EditorView } = await import("@codemirror/view");
			view = EditorView.findFromDOM(
				container.querySelector(".cm-editor") as HTMLElement,
			);
			if (!view) throw new Error("editor view not found");
			const handOver = () =>
				rerender(
					<Painted onLayout={note}>
						<TextFileEditor
							{...props}
							comparisonContent={COMPARISON}
							changeDiff={DIFF}
						/>
					</Painted>,
				);
			// Loads the file again, its change context still loading.
			const reload = () =>
				rerender(
					<Painted onLayout={note}>
						<TextFileEditor
							{...props}
							{...context}
							changeDiffLoading
							reloadKey={1}
						/>
					</Painted>,
				);
			return { container, view, frames, waiting, handOver, reload, unmount };
		}

		test("keeps the file out of sight, and shows it with its changes and their strips at its first change", async () => {
			const { container, view, frames, waiting, handOver } =
				await renderLoading();
			expect(waiting()).toBe(true);
			expect(
				container.querySelector(".text-file-editor-message"),
			).not.toBeNull();

			handOver();

			// The frame that hands the context over shows it all.
			expect(frames.at(-1)).toEqual({ waiting: false, strips: 2, line: 2 });
			expect(container.querySelector(".text-file-editor-message")).toBeNull();
			expect(selectedLine(view)).toBe(2);
		});

		test("opens at the first change only once git's diff has placed the strips", async () => {
			const { container, view, handOver } = await renderLoading({
				comparisonContent: COMPARISON,
			});
			// The comparison alone marks the changes, but places no strips.
			expect(container.querySelectorAll(".cm-deletedChunk").length).toBe(2);
			expect(container.querySelectorAll(".cm-changeStrip").length).toBe(0);
			expect(selectedLine(view)).toBe(1);

			handOver();

			expect(container.querySelectorAll(".cm-changeStrip").length).toBe(2);
			expect(selectedLine(view)).toBe(2);
		});

		describe("for a while at most", () => {
			// Holds back each timer the editor sets to stop waiting for the
			// change context, which it names showText, for the test to run, and
			// lets every other run.
			const held = new Map<number, () => void>();
			const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } =
				globalThis;
			beforeEach(() => {
				let next = 1_000_000;
				globalThis.setTimeout = ((
					handler: () => void,
					delay?: number,
					...rest: unknown[]
				) => {
					if (handler.name !== "showText") {
						return realSetTimeout(handler, delay, ...rest);
					}
					expect(delay).toBe(CONTEXT_WAIT_MS);
					next += 1;
					held.set(next, handler);
					return next;
				}) as typeof setTimeout;
				globalThis.clearTimeout = ((id?: number) => {
					if (!held.delete(id as number)) realClearTimeout(id);
				}) as typeof clearTimeout;
			});
			afterEach(() => {
				globalThis.setTimeout = realSetTimeout;
				globalThis.clearTimeout = realClearTimeout;
				held.clear();
			});
			const runHeld = () => {
				for (const [id, handler] of held) {
					held.delete(id);
					act(() => handler());
				}
			};

			test("shows nothing early when the context arrives in time", async () => {
				const { waiting, handOver } = await renderLoading();
				// The wait starts once the file's text has loaded.
				expect(held.size).toBe(1);
				expect(waiting()).toBe(true);

				handOver();

				expect(held.size).toBe(0);
				expect(waiting()).toBe(false);
				expect(document.querySelectorAll(".cm-changeStrip").length).toBe(2);
			});

			test("shows the text alone once the wait is over, and its changes when they land", async () => {
				const { container, view, waiting, handOver } = await renderLoading();

				runHeld();

				expect(waiting()).toBe(false);
				expect(container.querySelector(".text-file-editor-message")).toBeNull();
				expect(container.querySelectorAll(".cm-changeStrip").length).toBe(0);
				expect(selectedLine(view)).toBe(1);

				handOver();

				expect(container.querySelectorAll(".cm-changeStrip").length).toBe(2);
				expect(selectedLine(view)).toBe(2);
			});

			test("starts the wait again for each load of the file", async () => {
				const { container, waiting, reload } = await renderLoading();
				const [first] = held.keys();

				reload();
				await waitFor(() => {
					expect(held.size).toBe(1);
					expect(container.querySelector(".cm-content")).not.toBeNull();
				});
				expect(held.has(first)).toBe(false);
				expect(waiting()).toBe(true);

				runHeld();

				expect(waiting()).toBe(false);
			});

			test("stops waiting when the editor closes", async () => {
				const { unmount } = await renderLoading();
				expect(held.size).toBe(1);

				unmount();

				expect(held.size).toBe(0);
			});
		});
	});

	test("leaves a reader who has already moved the cursor where they are", async () => {
		const { view, addComparison } = await renderWithLateComparison();
		act(() => {
			view.dispatch({ selection: { anchor: view.state.doc.line(5).from } });
		});

		addComparison();
		await enabledButton("Next change");

		expect(selectedLine(view)).toBe(5);
	});

	test("greys out the change controls when there are no changes", async () => {
		globalThis.fetch = (async () =>
			new Response("a\nb\nc\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");

		for (const name of ["Previous change", "Next change"]) {
			const button = screen.getByRole("button", { name });
			expect(greyed(button)).toBe(true);
			fireEvent.click(button);
		}
		expect(view.state.selection.main.head).toBe(0);
	});

	test("has no change controls for a file without sides", async () => {
		globalThis.fetch = (async () =>
			new Response("a\nb\nc\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const { container } = render(
			<Editor filePath="notes.txt" repo="test-repo" />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		expect(screen.queryByRole("button", { name: "Next change" })).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Previous change" }),
		).toBeNull();
	});
});

describe("the on-screen keyboard", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	// The layout shrinks for the keyboard, which the test stands in for by
	// giving the editor's scroller a height and resizing the window.
	async function renderWithHeight(height: { value: number }) {
		globalThis.fetch = (async () =>
			new Response("a\nb\nc\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
		const { container } = render(
			<TextFileEditor filePath="notes.txt" repo="test-repo" />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		Object.defineProperty(view.scrollDOM, "clientHeight", {
			get: () => height.value,
		});
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
		// Every transaction the editor dispatches from here on.
		const dispatched: unknown[] = [];
		const dispatch = view.dispatch.bind(view);
		view.dispatch = ((...specs: Parameters<typeof view.dispatch>) => {
			dispatched.push(...specs);
			return dispatch(...specs);
		}) as typeof view.dispatch;
		const scrolls = () =>
			dispatched.filter((spec) => {
				const effects = (spec as { effects?: unknown }).effects;
				return (
					effects !== undefined &&
					(effects as { type: unknown }).type ===
						(EditorView.scrollIntoView(0) as unknown as { type: unknown }).type
				);
			}).length;
		return { view, scrolls };
	}

	function resize(height: { value: number }, value: number) {
		height.value = value;
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
	}

	test("brings the cursor back into view when the editor shrinks with focus", async () => {
		const height = { value: 600 };
		const { view, scrolls } = await renderWithHeight(height);
		Object.defineProperty(view, "hasFocus", { get: () => true });

		resize(height, 300);
		expect(scrolls()).toBe(1);

		// Growing again, as the keyboard goes down, leaves the text where it is.
		resize(height, 600);
		expect(scrolls()).toBe(1);
	});

	test("leaves the text where it is when the editor shrinks without focus", async () => {
		const height = { value: 600 };
		const { scrolls } = await renderWithHeight(height);

		resize(height, 300);
		expect(scrolls()).toBe(0);
	});
});

describe("staging", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderForStaging(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		fileContent = "a\nB\nc\n",
	) {
		const requests: RequestInit[] = [];
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				requests.push(init);
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(fileContent, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;

		// Under the error banner, which says that a stage got no answer.
		const { container } = render(
			<ErrorBannerProvider>
				<TextFileEditor
					filePath="notes.txt"
					repo="test-repo"
					comparisonContent={"a\nb\nc\n"}
					changeDiff={B_MODIFIED_DIFF}
					changeType="modified"
					onStaged={() => {}}
					{...props}
				/>
			</ErrorBannerProvider>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return { view, requests };
	}

	test("sends the selected lines as ranges", async () => {
		const { view, requests } = await renderForStaging();

		selectLines(view, 2);

		fireEvent.click(await enabledButton("Stage selection"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[2, 2]],
		});
	});

	test("names the diff its line numbers come from", async () => {
		const { view, requests } = await renderForStaging({
			changeDiff: B_MODIFIED_DIFF_WITH_BLOBS,
		});
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Stage selection"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[2, 2]],
			expectedBlobs: B_MODIFIED_BLOBS,
		});
	});

	test("asks for HEAD's copy with the context when its page builds the staged side from the answer", async () => {
		const { view, requests } = await renderForStaging({ askForHead: true });
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Stage selection"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: true },
		});
	});

	test("explains a refusal because the file changed since it was loaded", async () => {
		let staged = 0;
		const { view } = await renderForStaging({
			changeDiff: B_MODIFIED_DIFF_WITH_BLOBS,
			onStaged: () => {
				staged += 1;
			},
		});
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error: {
						code: "DIFF_CHANGED",
						message: "The diff changed since it was read",
					},
				}),
				{ status: 409, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Stage selection"));

		expect(
			await screen.findByText(
				"The file changed since it was loaded. Reload before staging.",
			),
		).toBeDefined();
		expect(staged).toBe(0);
	});

	// The page leaves the file once it is staged whole, so it asks for no
	// context.
	test("stages an untracked file whole, without ranges", async () => {
		const { requests } = await renderForStaging({
			changeType: "untracked",
			comparisonContent: "",
			changeDiff: null,
		});

		fireEvent.click(await enabledMenuItem("Stage file"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			expectedMtimeMs: 1,
		});
	});

	test("stages an empty untracked file, which marks no lines", async () => {
		const { view, requests } = await renderForStaging(
			{
				changeType: "untracked",
				comparisonContent: "",
				// An empty file's diff has headers but no hunk.
				changeDiff: newFileDiff(),
			},
			"",
		);

		const stageFile = await enabledMenuItem("Stage file");
		// With no lines, there is nothing to pick or to stage by line.
		expect(view.dom.querySelector(".cm-pickTarget") === null).toBe(true);
		expect(view.dom.querySelector(".cm-changeStrip") === null).toBe(true);
		fireEvent.click(stageFile);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			expectedMtimeMs: 1,
		});
	});

	test("hands on the repo's changes that a stage answers with", async () => {
		const changes = [
			{ path: "notes.txt", status: "modified", staged: true },
			{ path: "notes.txt", status: "modified", staged: false },
		];
		const handed: unknown[] = [];
		const { view } = await renderForStaging({
			onStaged: (files) => handed.push(files),
		});
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ files: changes }), {
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Stage selection"));

		// The page shows them as they are, without asking for the status again.
		await waitFor(() => {
			expect(handed).toEqual([changes]);
		});
	});

	test("leaves a cursor at the end of the selection once its lines are staged", async () => {
		const { view, requests } = await renderForStaging();

		selectLines(view, 1, 2);
		fireEvent.click(await enabledButton("Stage selection"));

		// Typing then goes in after the staged lines rather than over them.
		await waitFor(() => {
			expect(view.state.selection.main.empty).toBe(true);
		});
		expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
		expect(JSON.parse(requests[0].body as string).ranges).toEqual([[1, 2]]);
	});

	test("leaves the selection for another try when the stage fails", async () => {
		const { view } = await renderForStaging();
		selectLines(view, 1, 2);
		const selection = view.state.selection;

		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error: {
						code: "DIFF_CHANGED",
						message: "The diff changed since it was read",
					},
				}),
				{ status: 409, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		fireEvent.click(await enabledButton("Stage selection"));
		await screen.findByText(
			"The file changed since it was loaded. Reload before staging.",
		);
		expect(view.state.selection.eq(selection)).toBe(true);

		globalThis.fetch = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		fireEvent.click(await enabledButton("Stage selection"));
		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		expect(view.state.selection.eq(selection)).toBe(true);
	});

	test("leaves a selection made while the stage is in flight", async () => {
		let staged = 0;
		const { view } = await renderForStaging({
			onStaged: () => {
				staged += 1;
			},
		});
		let answer: (() => void) | null = null;
		globalThis.fetch = (() =>
			new Promise<Response>((resolve) => {
				answer = () =>
					resolve(
						new Response(JSON.stringify({ files: [] }), {
							headers: { "Content-Type": "application/json" },
						}),
					);
			})) as unknown as typeof fetch;

		selectLines(view, 1, 2);
		fireEvent.click(await enabledButton("Stage selection"));
		await waitFor(() => {
			expect(answer).not.toBeNull();
		});
		selectLines(view, 2, 3);
		const selection = view.state.selection;
		await act(async () => {
			answer?.();
		});

		await waitFor(() => {
			expect(staged).toBe(1);
		});
		expect(view.state.selection.eq(selection)).toBe(true);
	});

	test("follows the selection through an edit made while the stage is in flight", async () => {
		const { view } = await renderForStaging();
		let answer: (() => void) | null = null;
		globalThis.fetch = (() =>
			new Promise<Response>((resolve) => {
				answer = () =>
					resolve(
						new Response(JSON.stringify({ files: [] }), {
							headers: { "Content-Type": "application/json" },
						}),
					);
			})) as unknown as typeof fetch;

		selectLines(view, 2);
		fireEvent.click(await enabledButton("Stage selection"));
		await waitFor(() => {
			expect(answer).not.toBeNull();
		});
		// An edit above the selection moves it without changing it.
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "z\n" } });
		});
		await act(async () => {
			answer?.();
		});

		await waitFor(() => {
			expect(view.state.selection.main.empty).toBe(true);
		});
		expect(view.state.selection.main.head).toBe(view.state.doc.line(3).to);
	});

	describe("the browser's selection", () => {
		function browserSelection() {
			const selection = document.getSelection();
			if (!selection) throw new Error("no browser selection");
			return selection;
		}

		afterEach(() => {
			browserSelection().removeAllRanges();
		});

		test("goes with the selection when the editor lacks focus", async () => {
			const { view } = await renderForStaging();
			// The browser keeps the selection a person made after a tap on the
			// bar takes focus from the editor, and Chrome on Android keeps its
			// handles and menu over it.
			browserSelection().selectAllChildren(view.contentDOM);
			selectLines(view, 1, 2);

			fireEvent.click(await enabledButton("Stage selection"));

			await waitFor(() => {
				expect(view.state.selection.main.empty).toBe(true);
			});
			expect(browserSelection().rangeCount).toBe(0);
		});

		test("stays when it lies outside the editor", async () => {
			const { view } = await renderForStaging();
			const elsewhere = document.createElement("p");
			elsewhere.textContent = "elsewhere";
			document.body.append(elsewhere);
			browserSelection().selectAllChildren(elsewhere);
			selectLines(view, 1, 2);

			fireEvent.click(await enabledButton("Stage selection"));

			await waitFor(() => {
				expect(view.state.selection.main.empty).toBe(true);
			});
			expect(browserSelection().rangeCount).toBe(1);
			expect(elsewhere.contains(browserSelection().anchorNode)).toBe(true);
			elsewhere.remove();
		});

		test("is left to the editor while it has focus", async () => {
			const { view } = await renderForStaging();
			act(() => view.focus());
			selectLines(view, 1, 2);
			const selection = browserSelection();
			let cleared = 0;
			const removeAllRanges = selection.removeAllRanges.bind(selection);
			selection.removeAllRanges = () => {
				cleared += 1;
				removeAllRanges();
			};

			try {
				fireEvent.click(await enabledButton("Stage selection"));

				await waitFor(() => {
					expect(view.state.selection.main.empty).toBe(true);
				});
				expect(document.activeElement === view.contentDOM).toBe(true);
				expect(cleared).toBe(0);
			} finally {
				selection.removeAllRanges = removeAllRanges;
			}
		});
	});

	test("offers Save in place of staging while the buffer is dirty", async () => {
		const { view } = await renderForStaging();
		selectLines(view, 2);
		await enabledButton("Stage selection");

		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});

		// Staging acts on the file as saved, so the edits are saved first.
		await enabledButton("Save");
		expect(
			screen.queryByRole("button", { name: /^Stage (selection|file|\d)/ }) ===
				null,
		).toBe(true);
	});

	test("offers Stage selection only when a selection covers a change", async () => {
		const { view } = await renderForStaging();
		const stageSelection = () =>
			screen.queryByRole("button", { name: "Stage selection" });

		selectLines(view, 1, 2);
		await enabledButton("Stage selection");

		// Line 1 is unchanged, so staging it alone would do nothing.
		selectLines(view, 1);
		expect(stageSelection() === null).toBe(true);

		// A cursor selects nothing, even on a changed line.
		act(() => {
			view.dispatch({ selection: { anchor: view.state.doc.line(2).from } });
		});
		expect(stageSelection() === null).toBe(true);
	});

	test("hides the Stage button without an onStaged handler", async () => {
		const { view } = await renderForStaging({ onStaged: undefined });
		await enabledButton("Next change");

		selectLines(view, 2);

		expect(screen.queryByRole("button", { name: /^Stage/ }) === null).toBe(
			true,
		);
	});

	test("waits for the comparison and git's diff before staging by line", async () => {
		const first = await renderForStaging({ changeDiff: null });
		selectLines(first.view, 2);

		const stage = await screen.findByRole("button", {
			name: "Stage selection",
		});
		expect(greyed(stage)).toBe(true);

		cleanup();
		const second = await renderForStaging({ comparisonContent: undefined });
		selectLines(second.view, 2);

		expect(
			greyed(await screen.findByRole("button", { name: "Stage selection" })),
		).toBe(true);
	});
});

describe("unstaging", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderForUnstaging(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		fileContent = "a\nB\nc\n",
	) {
		const requests: RequestInit[] = [];
		const contentUrls: string[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				requests.push(init);
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			contentUrls.push(input);
			return new Response(fileContent, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\n"}
				changeDiff={B_MODIFIED_DIFF}
				changeType="modified"
				staged
				onUnstaged={() => {}}
				{...props}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return { container, view, requests, contentUrls };
	}

	test("loads the index content and offers Unstage in place of Save", async () => {
		const { view, contentUrls } = await renderForUnstaging();
		selectLines(view, 2);

		// The buffer comes from the staged blob, not the working tree.
		expect(
			contentUrls.some(
				(url) =>
					url.includes("/api/git/base-content") && url.includes("staged=false"),
			),
		).toBe(true);
		expect(
			await screen.findByRole("button", { name: "Unstage selection" }),
		).toBeDefined();
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Stage/ }) === null).toBe(
			true,
		);
	});

	test("sends the selected lines as ranges", async () => {
		const { view, requests } = await renderForUnstaging();

		selectLines(view, 2);

		fireEvent.click(await enabledButton("Unstage selection"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[2, 2]],
		});
	});

	test("takes focus as a touch on its text begins, but not on a strip or a deletion", async () => {
		const { container, view } = await renderForUnstaging();
		const strip = await waitFor(() => {
			const found = container.querySelector(".cm-changeStrip");
			if (!found) throw new Error("no strip");
			return found;
		});
		const deletion = container.querySelector(".cm-deletedChunkLine");
		if (!deletion) throw new Error("no deleted line");

		fireEvent.touchStart(strip);
		fireEvent.touchStart(deletion);
		expect(document.activeElement === view.contentDOM).toBe(false);

		fireEvent.touchStart(container.querySelectorAll(".cm-line")[1]);
		expect(document.activeElement === view.contentDOM).toBe(true);
	});

	test("leaves a touch on the working tree's text to the browser", async () => {
		const { container, view } = await renderForUnstaging({
			staged: false,
			onUnstaged: undefined,
			onStaged: () => {},
		});

		// Focus there raises the on-screen keyboard, which only a tap should do.
		fireEvent.touchStart(container.querySelectorAll(".cm-line")[1]);
		expect(document.activeElement === view.contentDOM).toBe(false);
	});

	test("changes nothing for a key, a paste or a cut", async () => {
		const { view } = await renderForUnstaging();
		act(() => view.focus());
		selectLines(view, 2);

		act(() => {
			fireEvent.keyDown(view.contentDOM, { key: "Enter", keyCode: 13 });
		});
		act(() => {
			fireEvent.paste(view.contentDOM, {
				clipboardData: { getData: () => "pasted" },
			});
		});
		let copied: string | null = null;
		act(() => {
			fireEvent.cut(view.contentDOM, {
				clipboardData: {
					clearData() {},
					setData(_type: string, text: string) {
						copied = text;
					},
				},
			});
		});

		expect(view.state.doc.toString()).toBe("a\nB\nc\n");
		// A cut copies the selected line, as a copy would.
		expect(copied === "B").toBe(true);
	});

	test("names the staged diff its line numbers come from", async () => {
		const { view, requests } = await renderForUnstaging({
			changeDiff: B_MODIFIED_DIFF_WITH_BLOBS,
		});

		selectLines(view, 2);
		fireEvent.click(await enabledButton("Unstage selection"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[2, 2]],
			expectedBlobs: B_MODIFIED_BLOBS,
		});
	});

	test("explains a refusal because the staged change is different now", async () => {
		let unstaged = 0;
		const { view } = await renderForUnstaging({
			changeDiff: B_MODIFIED_DIFF_WITH_BLOBS,
			onUnstaged: () => {
				unstaged += 1;
			},
		});
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					error: {
						code: "DIFF_CHANGED",
						message: "The diff changed since it was read",
					},
				}),
				{ status: 409, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Unstage selection"));

		expect(
			await screen.findByText(
				"The staged change is different now. Reload before unstaging.",
			),
		).toBeDefined();
		// Nothing was unstaged, so the buffer still shows the staged content.
		expect(unstaged).toBe(0);
		expect(view.state.doc.toString()).toBe("a\nB\nc\n");
	});

	// A staged view as its page holds it: each unstage hands it the next of
	// `contexts`, the index's text and the staged diff that the answer gives,
	// in one render, as the page does with an unstage's answer. The last
	// stays once they run out.
	function PagedStagedView({
		contexts,
		...props
	}: Partial<Parameters<typeof TextFileEditor>[0]> & {
		contexts: {
			text?: string;
			comparison: string;
			diff: string;
			changeType?: "added" | "modified" | null;
		}[];
	}) {
		const [at, setAt] = useState(0);
		const {
			text,
			comparison,
			diff,
			changeType = "modified",
		} = contexts[Math.min(at, contexts.length - 1)];
		return (
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				staged
				{...props}
				text={text}
				comparisonContent={comparison}
				changeDiff={diff}
				changeType={changeType}
				onUnstaged={() => setAt((value) => value + 1)}
			/>
		);
	}

	// Answers an unstage with the repo's changes, and any other request with
	// the index's text before it, and gathers the requests made.
	function serveIndex(index: string) {
		const requests: { url: string; body?: unknown }[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				requests.push({ url: input, body: JSON.parse(init.body as string) });
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			requests.push({ url: input });
			return new Response(index);
		}) as unknown as typeof fetch;
		return requests;
	}

	async function viewOf(container: HTMLElement) {
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	// The second and fourth lines' changes staged, and once the second's is
	// unstaged.
	const UNSTAGE_SECOND = [
		{
			comparison: "a\nb\nc\nd\n",
			diff: "@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n-d\n+D\n",
		},
		{
			text: "a\nb\nc\nD\n",
			comparison: "a\nb\nc\nd\n",
			diff: "@@ -1,4 +1,4 @@\n a\n b\n c\n-d\n+D\n",
		},
	];

	test("unstages by line again at once, naming the staged diff handed over with the index's text", async () => {
		const header = (blobs: string) =>
			`diff --git a/notes.txt b/notes.txt\nindex ${blobs} 100644\n--- a/notes.txt\n+++ b/notes.txt\n`;
		const before = `${"1".repeat(40)}..${"2".repeat(40)}`;
		const after = `${"1".repeat(40)}..${"3".repeat(40)}`;
		const requests = serveIndex("a\nB\nc\nD\n");
		const { container } = render(
			<PagedStagedView
				contexts={[
					{
						...UNSTAGE_SECOND[0],
						diff: header(before) + UNSTAGE_SECOND[0].diff,
					},
					{
						...UNSTAGE_SECOND[1],
						diff: header(after) + UNSTAGE_SECOND[1].diff,
					},
				]}
			/>,
		);
		const view = await viewOf(container);

		selectLines(view, 2);
		fireEvent.click(await enabledButton("Unstage selection"));
		await waitFor(() => {
			expect(view.state.doc.toString()).toBe("a\nb\nc\nD\n");
		});

		// The text and the diff that describes it arrive together, so the next
		// lines unstage straight away, named by the new diff, and nothing is
		// read again.
		selectLines(view, 4);
		const unstage = screen.getByRole("button", { name: "Unstage selection" });
		expect(greyed(unstage)).toBe(false);
		fireEvent.click(unstage);
		await waitFor(() => {
			expect(requests.length).toBe(3);
		});
		expect(requests.map(({ url, body }) => body ?? url)).toEqual([
			expect.stringContaining("/api/git/base-content"),
			{
				path: "notes.txt",
				ranges: [[2, 2]],
				expectedBlobs: before,
				context: { head: false },
			},
			{
				path: "notes.txt",
				ranges: [[4, 4]],
				expectedBlobs: after,
				context: { head: false },
			},
		]);
	});

	test("unstages a staged new file by line, or whole through the page's action", async () => {
		let unstagedWhole = 0;
		const { container, requests } = await renderForUnstaging(
			{
				changeType: "added",
				comparisonContent: "",
				changeDiff: NEW_FILE.diff,
				fileAction: {
					label: "Unstage file",
					onClick: () => {
						unstagedWhole += 1;
					},
				},
			},
			NEW_FILE.file,
		);

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([
				["line", 1, "+"],
				["line", 2, "+"],
				["line", 3, "+"],
			]);
		});
		fireEvent.click(await enabledMenuItem("Unstage file"));
		expect(unstagedWhole).toBe(1);
		expect(requests.length).toBe(0);

		await tap(container, 2);
		fireEvent.click(await enabledButton("Unstage 1 line"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(JSON.parse(requests[0].body as string)).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[2, 2]],
			expectedBlobs: NEW_FILE_BLOBS,
		});
	});

	test("empties the staged view of a new file once all of it is unstaged, and leaves it no strip", async () => {
		serveIndex(NEW_FILE.file);
		// The index holds nothing of a file it no longer tracks, and HEAD has
		// none of it either.
		const { container } = render(
			<PagedStagedView
				contexts={[
					{ comparison: "", diff: NEW_FILE.diff, changeType: "added" },
					{ text: "", comparison: "", diff: "", changeType: null },
				]}
			/>,
		);
		const view = await viewOf(container);

		fireEvent.click(await enabledButton("Unstage the change at line 1"));

		await waitFor(() => {
			expect(view.state.doc.toString()).toBe("");
		});
		expect(container.querySelector(".text-file-editor-error") === null).toBe(
			true,
		);
		expect(container.querySelector(".cm-changeStrip") === null).toBe(true);
	});

	test("leaves no strip once its last staged change is unstaged", async () => {
		serveIndex("a\nB\nc\n");
		const { container } = render(
			<PagedStagedView
				contexts={[
					{ comparison: "a\nb\nc\n", diff: B_MODIFIED_DIFF },
					// Nothing is staged now, so the index is HEAD's copy, and its
					// diff against HEAD is empty.
					{
						text: "a\nb\nc\n",
						comparison: "a\nb\nc\n",
						diff: "",
						changeType: null,
					},
				]}
			/>,
		);
		const view = await viewOf(container);

		fireEvent.click(await enabledButton("Unstage the change at line 2"));

		await waitFor(() => {
			expect(view.state.doc.toString()).toBe("a\nb\nc\n");
		});
		expect(container.querySelector(".cm-changeStrip") === null).toBe(true);
		expect(container.querySelector(".cm-deletedChunk") === null).toBe(true);
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("keeps the editor when an unstage changes the staged content", async () => {
		const requests = serveIndex("a\nB\nc\nD\n");
		const { container } = render(<PagedStagedView contexts={UNSTAGE_SECOND} />);
		const view = await viewOf(container);

		selectLines(view, 2);
		fireEvent.click(await enabledButton("Unstage selection"));

		const { EditorView } = await import("@codemirror/view");
		const currentView = () =>
			EditorView.findFromDOM(
				container.querySelector(".cm-editor") as HTMLElement,
			);
		await waitFor(() => {
			expect(currentView()?.state.doc.toString()).toBe("a\nb\nc\nD\n");
		});
		// A rebuilt editor would start again at the top of the file, so the
		// buffer must change in place. Compared as a boolean, since printing two
		// editor views on a mismatch takes the test runner practically forever.
		expect(currentView() === view).toBe(true);
		// Its changes are those the handed diff describes, drawn at once.
		expect(
			[...container.querySelectorAll(".cm-changeStripButton")].map((button) =>
				button.getAttribute("aria-label"),
			),
		).toEqual(["Unstage the change at line 4"]);
		expect(requests.filter(({ body }) => body === undefined).length).toBe(1);
	});

	test("leaves a cursor at the end of the selection once its lines are unstaged", async () => {
		serveIndex("a\nB\nc\nD\n");
		const { container } = render(<PagedStagedView contexts={UNSTAGE_SECOND} />);
		const view = await viewOf(container);

		selectLines(view, 2, 3);
		fireEvent.click(await enabledButton("Unstage selection"));

		await waitFor(() => {
			expect(view.state.doc.toString()).toBe("a\nb\nc\nD\n");
		});
		expect(view.state.selection.main.empty).toBe(true);
		expect(view.state.selection.main.head).toBe(view.state.doc.line(3).to);
	});
});

describe("handed text", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	const props = {
		filePath: "notes.txt",
		repo: "test-repo",
		comparisonContent: "a\nb\nc\n",
		changeType: "modified" as const,
		staged: true,
		onUnstaged: () => {},
	};

	async function viewOf(container: HTMLElement) {
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	test("shows without the file being read", async () => {
		const urls: string[] = [];
		globalThis.fetch = (async (input: string) => {
			urls.push(input);
			return new Response("never read");
		}) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				{...props}
				text={"a\nB\nc\n"}
				changeDiff={B_MODIFIED_DIFF}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelector(".cm-changeStrip")).not.toBeNull();
		});
		expect((await viewOf(container)).state.doc.toString()).toBe("a\nB\nc\n");
		expect(urls).toEqual([]);
	});

	for (const hidden of [true, false]) {
		test(`${hidden ? "moves a hidden view to the change it brings" : "leaves a view on screen where it is"}`, async () => {
			globalThis.fetch = (async () =>
				new Response("never read")) as unknown as typeof fetch;
			const head = Array.from({ length: 50 }, (_, at) => `l${at + 1}`);
			const text = (...changed: number[]) =>
				`${head.map((line, at) => (changed.includes(at + 1) ? line.toUpperCase() : line)).join("\n")}\n`;
			const hunk = (line: number) =>
				`@@ -${line - 1},3 +${line - 1},3 @@\n l${line - 1}\n-l${line}\n+L${line}\n l${line + 1}\n`;
			const editor = (changed: number[]) => (
				<TextFileEditor
					{...props}
					hidden={hidden}
					comparisonContent={`${head.join("\n")}\n`}
					text={text(...changed)}
					changeDiff={changed.map(hunk).join("")}
				/>
			);
			const { container, rerender } = render(editor([2]));
			await waitFor(() => {
				expect(container.querySelector(".cm-changeStrip")).not.toBeNull();
			});
			const view = await viewOf(container);
			const cursorLine = () =>
				view.state.doc.lineAt(view.state.selection.main.head).number;
			// It opens at its first change.
			expect(cursorLine()).toBe(2);

			// The fortieth line's change is staged from the working tree.
			act(() => {
				rerender(editor([2, 40]));
			});

			expect(view.state.doc.line(40).text).toBe("L40");
			expect(cursorLine()).toBe(hidden ? 40 : 2);
		});
	}

	test("handed over while the file is read is taken as the newer", async () => {
		let answer: (() => void) | null = null;
		globalThis.fetch = (() =>
			new Promise<Response>((resolve) => {
				answer = () => resolve(new Response("a\nB\nc\n"));
			})) as unknown as typeof fetch;
		const { container, rerender } = render(
			<TextFileEditor {...props} changeDiff={B_MODIFIED_DIFF} />,
		);
		await waitFor(() => {
			expect(answer).not.toBeNull();
		});

		// The change is unstaged from elsewhere while the read is out.
		rerender(<TextFileEditor {...props} text={"a\nb\nc\n"} changeDiff="" />);
		await act(async () => {
			answer?.();
		});

		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		expect((await viewOf(container)).state.doc.toString()).toBe("a\nb\nc\n");
	});

	test("takes the buffer's place along with the context handed with it", async () => {
		globalThis.fetch = (async () =>
			new Response("never read")) as unknown as typeof fetch;
		const { container, rerender } = render(
			<TextFileEditor
				{...props}
				comparisonContent={"a\nb\nc\nd\n"}
				text={"a\nB\nc\nD\n"}
				changeDiff={"@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n-d\n+D\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-changeStrip").length).toBe(2);
		});
		const view = await viewOf(container);
		// Each new pair of text and number of strips the editor draws from here
		// on.
		const shown = () =>
			`${JSON.stringify(view.state.doc.toString())} ${
				container.querySelectorAll(".cm-changeStrip").length
			}`;
		const drawn: string[] = [];
		let last = shown();
		const { EditorView } = await import("@codemirror/view");
		const dispatch = view.dispatch.bind(view);
		view.dispatch = ((...specs: Parameters<typeof view.dispatch>) => {
			dispatch(...specs);
			if (shown() !== last) drawn.push(shown());
			last = shown();
		}) as typeof view.dispatch;

		// The fourth line's change is staged from the working tree.
		act(() => {
			rerender(
				<TextFileEditor
					{...props}
					comparisonContent={"a\nb\nc\nd\n"}
					text={"a\nb\nc\nD\n"}
					changeDiff={"@@ -1,4 +1,4 @@\n a\n b\n c\n-d\n+D\n"}
				/>,
			);
		});

		// One redraw, of the new text and the change it holds, in the same
		// editor.
		expect(drawn).toEqual([`${JSON.stringify("a\nb\nc\nD\n")} 1`]);
		expect(
			EditorView.findFromDOM(
				container.querySelector(".cm-editor") as HTMLElement,
			) === view,
		).toBe(true);
	});
});

describe("getLineChanges", () => {
	async function apply(previous: string, next: string) {
		const { ChangeSet, Text } = await import("@codemirror/state");
		const changes = getLineChanges(previous, next);
		return ChangeSet.of(changes, previous.length)
			.apply(Text.of(previous.split("\n")))
			.toString();
	}

	test("turns one text into the other", async () => {
		const cases: [string, string][] = [
			["a\nb\nc\n", "a\nB\nc\n"],
			["a\nb\nc\nd\ne\n", "a\nc\nd\nx\ny\ne\n"],
			["a\nb", "a\nb\n"],
			["a\nb\n", "a\nb"],
			["", "a\n"],
			["a\n", ""],
			["a\nb\n", "a\nb\n"],
		];
		for (const [previous, next] of cases) {
			expect(await apply(previous, next)).toBe(next);
		}
	});

	test("leaves unchanged lines out of every edit", () => {
		expect(getLineChanges("a\nb\nc\nd\ne\n", "a\nB\nc\nd\nE\n")).toEqual([
			{ from: 2, to: 4, insert: "B\n" },
			{ from: 8, to: 10, insert: "E\n" },
		]);
	});
});

describe("line picking", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	// Lines 2 and 4 are modified: each has a deletion anchored to it.
	const MODIFIED = {
		file: "a\nB\nc\nD\ne\n",
		comparison: "a\nb\nc\nd\ne\n",
		diff: "@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n-d\n+D\n e\n",
	};
	// "b" is deleted outright, so the deletion anchors to the unchanged "c".
	const DELETED = {
		file: "a\nc\n",
		comparison: "a\nb\nc\n",
		diff: "@@ -1,3 +1,2 @@\n a\n-b\n c\n",
	};

	function mockFetch(file: string) {
		const requests: unknown[] = [];
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				requests.push(JSON.parse(init.body as string));
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(file, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;
		return requests;
	}

	async function renderForPicking(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		{ file, comparison, diff } = MODIFIED,
	) {
		const requests = mockFetch(file);
		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={comparison}
				changeDiff={diff}
				changeType="modified"
				onStaged={() => {}}
				{...props}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return { container, view, requests };
	}

	function contentLine(container: HTMLElement, line: number) {
		return container.querySelectorAll(".cm-line")[line - 1];
	}

	test("offers a target beside each changed line and deletion only", async () => {
		const { container } = await renderForPicking();

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([
				["deletion", 2, "−"],
				["line", 2, "+"],
				["deletion", 4, "−"],
				["line", 4, "+"],
			]);
		});
	});

	test("tapping a changed line picks it, and tapping again unpicks it", async () => {
		const { container } = await renderForPicking();

		await tap(container, 2);

		await screen.findByRole("button", { name: "Stage 1 line" });
		expect(contentLine(container, 2).classList.contains("cm-pickedLine")).toBe(
			true,
		);
		// A modified line stages with its deletion, so both show as picked.
		expect(pickTargets(container).slice(0, 2)).toEqual([
			["deletion", 2, "✓"],
			["line", 2, "✓"],
		]);
		expect(
			container
				.querySelector(".cm-deletedChunk")
				?.classList.contains("cm-deletedChunk--picked"),
		).toBe(true);

		await tap(container, 2);

		await waitFor(() => {
			expect(
				screen.queryByRole("button", { name: "Stage 1 line" }) === null,
			).toBe(true);
		});
		expect(contentLine(container, 2).classList.contains("cm-pickedLine")).toBe(
			false,
		);
	});

	test("tapping a changed line's number picks it too", async () => {
		const { container } = await renderForPicking();
		const lineNumber = (line: number) =>
			waitFor(() => {
				const found = [
					...container.querySelectorAll<HTMLElement>(
						".cm-lineNumbers .cm-gutterElement",
					),
				].find((element) => element.textContent === String(line));
				if (!found) throw new Error(`no number for line ${line}`);
				return found;
			});

		// Line 1 is unchanged, so its number picks nothing and lets the press
		// through.
		const unchanged = await lineNumber(1);
		expect(fireEvent.mouseDown(unchanged)).toBe(true);
		act(() => {
			fireEvent.click(unchanged);
		});
		expect(screen.queryByRole("button", { name: "Stage 1 line" })).toBeNull();

		// Line 2 is modified, so its number picks it, swallowing the press as
		// the gutter's own target does.
		const changed = await lineNumber(2);
		expect(fireEvent.mouseDown(changed)).toBe(false);
		act(() => {
			fireEvent.click(changed);
		});
		await screen.findByRole("button", { name: "Stage 1 line" });
		expect(contentLine(container, 2).classList.contains("cm-pickedLine")).toBe(
			true,
		);
	});

	// Each kind of target that picks line 2: its gutter cell, its deletion's
	// gutter cell, and its number.
	function linePickTargets(container: HTMLElement) {
		return waitFor(() => {
			const line = container.querySelector(
				'.cm-pickTarget--line[data-pick-line="2"]',
			);
			const deletion = container.querySelector(
				'.cm-pickTarget--deletion[data-pick-line="2"]',
			);
			const number = [
				...container.querySelectorAll(".cm-lineNumbers .cm-gutterElement"),
			].find((element) => element.textContent === "2");
			if (!line || !deletion || !number) throw new Error("no pick targets");
			return { line, deletion, number };
		});
	}

	test("swallows a press on a target, and takes focus from the editor while the keyboard is down", async () => {
		const { container, view } = await renderForPicking();
		const targets = await linePickTargets(container);

		// The press is swallowed while the editor does not have focus too.
		for (const target of Object.values(targets)) {
			expect(fireEvent.mouseDown(target)).toBe(false);
		}

		// A tap while the editor has focus would raise the keyboard. The
		// selection outlasts the focus.
		expect(pressesInEditor(view, targets)).toEqual([
			{ name: "line", swallowed: true, focused: false, selectionKept: true },
			{
				name: "deletion",
				swallowed: true,
				focused: false,
				selectionKept: true,
			},
			{ name: "number", swallowed: true, focused: false, selectionKept: true },
		]);
	});

	test("swallows a press on a target, and keeps focus in the editor while the keyboard is up", async () => {
		const { container, view } = await renderForPicking();
		const targets = await linePickTargets(container);
		raiseKeyboard();

		// Losing focus would lower the keyboard.
		expect(pressesInEditor(view, targets)).toEqual([
			{ name: "line", swallowed: true, focused: true, selectionKept: true },
			{ name: "deletion", swallowed: true, focused: true, selectionKept: true },
			{ name: "number", swallowed: true, focused: true, selectionKept: true },
		]);

		// The tap that follows the press still picks the line.
		const selection = view.state.selection;
		act(() => {
			fireEvent.click(targets.line);
		});
		await screen.findByRole("button", { name: "Stage 1 line" });
		expect(document.activeElement === view.contentDOM).toBe(true);
		expect(view.state.selection.eq(selection)).toBe(true);
	});

	test("stages the picked lines in place of the selection", async () => {
		const { container, view, requests } = await renderForPicking();
		act(() => {
			view.dispatch({ selection: { anchor: 0 } });
		});

		await tap(container, 2);
		await tap(container, 4);

		fireEvent.click(await enabledButton("Stage 2 lines"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [
				[2, 2],
				[4, 4],
			],
		});
	});

	test("leaves a cursor at the end of the selection once the picked lines are staged", async () => {
		const { container, view, requests } = await renderForPicking();
		selectLines(view, 1, 2);
		await tap(container, 4);

		fireEvent.click(await enabledButton("Stage 1 line"));

		await waitFor(() => {
			expect(view.state.selection.main.empty).toBe(true);
		});
		expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[4, 4]],
			context: { head: false },
		});
		// The selected change, which the picks left out, is not offered next.
		expect(
			screen.queryByRole("button", { name: "Stage selection" }),
		).toBeNull();
	});

	test("leaves the picks and the selection when the picked lines fail to stage", async () => {
		const { container, view } = await renderForPicking();
		selectLines(view, 1, 2);
		const selection = view.state.selection;
		await tap(container, 4);

		const load = globalThis.fetch;
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method !== "POST") return load(input, init);
			return new Response(
				JSON.stringify({
					error: {
						code: "DIFF_CHANGED",
						message: "The diff changed since it was read",
					},
				}),
				{ status: 409, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		fireEvent.click(await enabledButton("Stage 1 line"));

		await screen.findByText(
			"The file changed since it was loaded. Reload before staging.",
		);
		expect(view.state.selection.eq(selection)).toBe(true);
		expect(await enabledButton("Stage 1 line")).toBeDefined();
	});

	test("names the diff the picked lines come from", async () => {
		const blobs = `${"a".repeat(40)}..${"b".repeat(40)}`;
		const { container, requests } = await renderForPicking(
			{},
			{
				...MODIFIED,
				diff: `diff --git a/notes.txt b/notes.txt\nindex ${blobs} 100644\n--- a/notes.txt\n+++ b/notes.txt\n${MODIFIED.diff}`,
			},
		);

		await tap(container, 4);
		fireEvent.click(await enabledButton("Stage 1 line"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[4, 4]],
			expectedBlobs: blobs,
		});
	});

	test("picks a deletion through its own target, staging it with the line below", async () => {
		const { container, requests } = await renderForPicking({}, DELETED);

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([["deletion", 2, "−"]]);
		});

		await tap(container, 2, "deletion");

		const stage = await enabledButton("Stage 1 line");
		expect(
			container
				.querySelector(".cm-deletedChunk")
				?.classList.contains("cm-deletedChunk--picked"),
		).toBe(true);
		// The anchor line itself is unchanged, so it is not marked as picked.
		expect(contentLine(container, 2).classList.contains("cm-pickedLine")).toBe(
			false,
		);

		fireEvent.click(stage);
		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: false },
		});
	});

	// Lines 2 to 4 are each modified, so git lists their three deleted lines
	// together, above the three lines that replace them.
	const RUN = {
		file: "a\nB\nC\nD\ne\n",
		comparison: "a\nb\nc\nd\ne\n",
		diff: "@@ -1,5 +1,5 @@\n a\n-b\n-c\n-d\n+B\n+C\n+D\n e\n",
	};

	// Each block of deleted lines drawn, by its text and whether it is picked.
	function deletedBlocks(container: HTMLElement) {
		return [...container.querySelectorAll(".cm-deletedChunk")].map((block) => [
			block.textContent,
			block.classList.contains("cm-deletedChunk--picked") ? "picked" : "",
		]);
	}

	test("offers each deleted line of a modified run through the line in its place", async () => {
		const { container } = await renderForPicking({}, RUN);

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([
				["deletion", 2, "−"],
				["deletion", 3, "−"],
				["deletion", 4, "−"],
				["line", 2, "+"],
				["line", 3, "+"],
				["line", 4, "+"],
			]);
		});
		// The deleted lines are drawn a line to a block, joined into one.
		expect(
			[...container.querySelectorAll(".cm-deletedChunk")].map(
				(block) => block.className,
			),
		).toEqual([
			"cm-deletedChunk cm-deletedChunk--joinedBelow",
			"cm-deletedChunk cm-deletedChunk--joinedAbove cm-deletedChunk--joinedBelow",
			"cm-deletedChunk cm-deletedChunk--joinedAbove",
		]);
		// A block joined to the one above has no padding on top, so its target
		// drops its own and the sign stays beside the block's first line.
		expect(
			[...container.querySelectorAll(".cm-pickTarget--deletion")].map(
				(target) => target.classList.contains("cm-pickTarget--joinedAbove"),
			),
		).toEqual([false, true, true]);
	});

	test("picking a modified run's last line picks only the deleted line in its place", async () => {
		const { container, requests } = await renderForPicking({}, RUN);

		await tap(container, 4);

		const stage = await enabledButton("Stage 1 line");
		expect(pickTargets(container)).toEqual([
			["deletion", 2, "−"],
			["deletion", 3, "−"],
			["deletion", 4, "✓"],
			["line", 2, "+"],
			["line", 3, "+"],
			["line", 4, "✓"],
		]);
		expect(deletedBlocks(container)).toEqual([
			["b", ""],
			["c", ""],
			["d", "picked"],
		]);

		fireEvent.click(stage);
		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[4, 4]],
			context: { head: false },
		});
	});

	test("a modified run's deleted line picks the line in its place", async () => {
		const { container } = await renderForPicking({}, RUN);

		await tap(container, 3, "deletion");

		await enabledButton("Stage 1 line");
		expect(contentLine(container, 3).classList.contains("cm-pickedLine")).toBe(
			true,
		);
		expect(deletedBlocks(container)).toEqual([
			["b", ""],
			["c", "picked"],
			["d", ""],
		]);
	});

	test("picks a run's extra deleted lines with its last added line", async () => {
		// B and C take the place of b, c and d, so C goes with both c and d.
		const { container } = await renderForPicking(
			{},
			{
				file: "a\nB\nC\ne\n",
				comparison: "a\nb\nc\nd\ne\n",
				diff: "@@ -1,5 +1,4 @@\n a\n-b\n-c\n-d\n+B\n+C\n e\n",
			},
		);

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([
				["deletion", 2, "−"],
				["deletion", 3, "−"],
				["line", 2, "+"],
				["line", 3, "+"],
			]);
		});

		await tap(container, 3);

		await enabledButton("Stage 1 line");
		expect(deletedBlocks(container)).toEqual([
			["b", ""],
			["cd", "picked"],
		]);
	});

	test("ignores taps until git's diff arrives", async () => {
		const requests = mockFetch(MODIFIED.file);
		const props = {
			filePath: "notes.txt",
			repo: "test-repo",
			comparisonContent: MODIFIED.comparison,
			changeType: "modified" as const,
			onStaged: () => {},
		};
		const { container, rerender } = render(
			<TextFileEditor {...props} changeDiff={null} />,
		);

		// The editor's own diff offers targets, but only git's diff can say which
		// lines staging will act on, so they wait.
		await tap(container, 2);
		expect(pickTargets(container)).toContainEqual(["line", 2, "+"]);
		expect(container.querySelector(".cm-pickTarget--waiting")).not.toBeNull();
		expect(
			screen.queryByRole("button", { name: "Stage 1 line" }) === null,
		).toBe(true);

		rerender(<TextFileEditor {...props} changeDiff={MODIFIED.diff} />);
		// Presence is compared as a boolean throughout, since printing an editor
		// element on a mismatch would take the test runner practically forever.
		await waitFor(() => {
			expect(container.querySelector(".cm-pickTarget--waiting") === null).toBe(
				true,
			);
		});

		await tap(container, 2);
		fireEvent.click(await enabledButton("Stage 1 line"));
		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: false },
		});
	});

	test("refuses to stage lines when git's diff no longer describes the buffer", async () => {
		// git's diff describes "B" on line 2, but the buffer shows "X": the file
		// changed on disk after the editor loaded it.
		const { container, view } = await renderForPicking(
			{},
			{
				file: "a\nX\nc\nD\ne\n",
				comparison: MODIFIED.comparison,
				diff: MODIFIED.diff,
			},
		);

		await screen.findByText(
			"Git's diff doesn't match this file. Reload, or stage the whole file, from the ⋮ menu.",
		);
		expect(container.querySelector(".cm-pickTarget--waiting")).not.toBeNull();

		// The editor's own diff still shows line 2 as changed, but a selection
		// of it cannot be staged.
		selectLines(view, 2);
		expect(
			greyed(await screen.findByRole("button", { name: "Stage selection" })),
		).toBe(true);

		await tap(container, 2);
		expect(
			screen.queryByRole("button", { name: "Stage 1 line" }) === null,
		).toBe(true);
	});

	test("says why lines picked before git's diff stopped matching cannot be staged", async () => {
		mockFetch(MODIFIED.file);
		const props = {
			filePath: "notes.txt",
			repo: "test-repo",
			comparisonContent: MODIFIED.comparison,
			changeType: "modified" as const,
			onStaged: () => {},
		};
		const { container, rerender } = render(
			<TextFileEditor {...props} changeDiff={MODIFIED.diff} />,
		);
		await tap(container, 2);
		expect((await enabledButton("Stage 1 line")).hasAttribute("title")).toBe(
			false,
		);

		// git's diff now has "X" on line 2, where the buffer still shows "B".
		rerender(
			<TextFileEditor
				{...props}
				changeDiff={"@@ -1,5 +1,5 @@\n a\n-b\n+X\n c\n-d\n+D\n e\n"}
			/>,
		);

		await waitFor(() => {
			const stage = screen.getByRole("button", { name: "Stage 1 line" });
			expect(greyed(stage)).toBe(true);
			expect(stage.title).toBe("Git's diff doesn't match this file");
		});
	});

	test("an edit clears the picks", async () => {
		const { container, view } = await renderForPicking();
		await tap(container, 2);
		await screen.findByRole("button", { name: "Stage 1 line" });

		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});

		await screen.findByRole("button", { name: "Save" });
		expect(pickTargets(container).filter(([, , text]) => text === "✓")).toEqual(
			[],
		);
	});

	test("offers a target beside every line of an untracked file", async () => {
		const { container, requests } = await renderForPicking(
			{ changeType: "untracked" },
			NEW_FILE,
		);

		await waitFor(() => {
			expect(pickTargets(container)).toEqual([
				["line", 1, "+"],
				["line", 2, "+"],
				["line", 3, "+"],
			]);
		});
		// The menu stages the file whole.
		await enabledMenuItem("Stage file");

		await tap(container, 1);
		await tap(container, 3);
		fireEvent.click(await enabledButton("Stage 2 lines"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		// The lines are those of the file's diff against nothing, which the
		// server reads in place of its diff against the index.
		expect(requests[0]).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [
				[1, 1],
				[3, 3],
			],
			expectedBlobs: NEW_FILE_BLOBS,
			untracked: true,
		});
	});

	test("offers only Stage file for an untracked file its diff does not describe exactly", async () => {
		// As for a file that is not UTF-8: the server says its diff is not exact.
		const { container } = await renderForPicking(
			{ changeType: "untracked", changeDiffExact: false },
			NEW_FILE,
		);

		await enabledMenuItem("Stage file");
		await waitFor(() => {
			expect(pickTargets(container)).toEqual([]);
		});
		// Its lines are marked from its content, with nothing to stage alone.
		expect(container.querySelectorAll(".cm-changedLine--added").length).toBe(3);
		expect(container.querySelector(".cm-changeStrip") === null).toBe(true);
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("shows an untracked file its diff does not describe exactly without a pick gutter from the first frame", async () => {
		// React schedules this render as it does one for a fetched context,
		// rather than in act(), which would run every later render before the
		// test could look.
		const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		const wasAct = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
		globalThis.fetch = (async () =>
			new Response(NEW_FILE.file, {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const until = async (condition: () => boolean) => {
			for (let tries = 0; !condition(); tries++) {
				if (tries > 200) throw new Error("timed out");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		};
		// Whether each frame the page renders shows a pick gutter, read once
		// the task that rendered it is done, as the browser would paint it.
		// Each frame takes long enough that React leaves any further render
		// to a later task, as it does on a phone.
		const frames: boolean[] = [];
		const now = performance.now.bind(performance);
		let spent = 0;
		performance.now = () => now() + spent;
		const note = () => {
			spent += 50;
			queueMicrotask(() => {
				frames.push(container.querySelector(".cm-pickGutter") !== null);
			});
		};
		const props = {
			filePath: "notes.txt",
			repo: "test-repo",
			changeType: "untracked" as const,
			onStaged: () => {},
		};
		try {
			root.render(
				<Painted onLayout={note}>
					<TextFileEditor {...props} changeDiffLoading />
				</Painted>,
			);
			await until(() => container.querySelector(".cm-content") !== null);
			expect(container.querySelector(".cm-pickGutter") === null).toBe(false);
			// As a file that is not UTF-8: the server says its diff is not
			// exact.
			root.render(
				<Painted onLayout={note}>
					<TextFileEditor
						{...props}
						comparisonContent={NEW_FILE.comparison}
						changeDiff={NEW_FILE.diff}
						changeDiffExact={false}
					/>
				</Painted>,
			);
			await until(() => frames.length === 2);

			// The first frame came before the file loaded.
			expect(frames).toEqual([false, false]);
		} finally {
			root.unmount();
			container.remove();
			performance.now = now;
			actEnvironment.IS_REACT_ACT_ENVIRONMENT = wasAct;
		}
	});

	test("offers only Stage file, with no notice, for an untracked file its diff does not describe", async () => {
		// As a clean filter that changes the file's text would.
		const { container } = await renderForPicking(
			{ changeType: "untracked" },
			{
				file: "one\ntwo\n",
				comparison: "",
				diff: newFileDiff("@@ -0,0 +1,2 @@", "+ONE", "+TWO"),
			},
		);

		await enabledMenuItem("Stage file");
		await waitFor(() => {
			expect(pickTargets(container)).toEqual([]);
		});
		expect(container.querySelectorAll(".cm-changedLine--added").length).toBe(2);
		expect(container.querySelector(".cm-changeStrip") === null).toBe(true);
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("keeps an untracked file's targets while its buffer is edited", async () => {
		const { container, view } = await renderForPicking(
			{ changeType: "untracked" },
			NEW_FILE,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-pickTarget--waiting") === null).toBe(
				true,
			);
		});

		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});

		await screen.findByRole("button", { name: "Save" });
		// git's diff no longer describes the buffer, so the targets wait, but
		// they stay, and no notice comes.
		expect(pickTargets(container).length).toBe(3);
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("stays in an untracked file staged by line, and leaves one staged whole", async () => {
		let stagedByLine = 0;
		let stagedWhole = 0;
		const { container } = await renderForPicking(
			{
				changeType: "untracked",
				onStaged: () => {
					stagedByLine += 1;
				},
				onFileStaged: () => {
					stagedWhole += 1;
				},
			},
			NEW_FILE,
		);

		await tap(container, 2);
		fireEvent.click(await enabledButton("Stage 1 line"));
		await waitFor(() => {
			expect(stagedByLine).toBe(1);
		});

		fireEvent.click(await enabledMenuItem("Stage file"));
		await waitFor(() => {
			expect(stagedWhole).toBe(1);
		});
		expect(stagedByLine).toBe(1);
	});

	test("offers no targets when the server refuses writes", async () => {
		for (const props of [
			{ readOnly: true, readOnlyLabel: "Writes are off" },
			{
				readOnly: true,
				readOnlyLabel: "Writes are off",
				staged: true,
				onStaged: undefined,
				onUnstaged: () => {},
			},
		]) {
			const { container } = await renderForPicking(props, {
				// A buffer git's diff does not describe would otherwise ask for a
				// reload, which a read-only view has no use for.
				file: "a\nX\nc\nD\ne\n",
				comparison: MODIFIED.comparison,
				diff: MODIFIED.diff,
			});
			await screen.findByText("Writes are off");

			expect(barStatus(container)).toBe("Writes are off");
			expect(pickTargets(container)).toEqual([]);
			expect(screen.queryByRole("button", { name: /^Stage/ }) === null).toBe(
				true,
			);
			// The staged side's Unstage stays greyed out.
			expect(
				screen
					.queryAllByRole("button", { name: /^Unstage/ })
					.map((button) => [button.textContent, greyed(button)]),
			).toEqual("staged" in props ? [["Unstage", true]] : []);
			expect(container.querySelector(".text-file-editor-notice") === null).toBe(
				true,
			);
			cleanup();
		}
	});

	describe("with a draft from earlier", () => {
		// The draft changes line 3, which is otherwise unchanged.
		const DRAFT = "a\nB\nC\nD\ne\n";

		beforeEach(() => {
			writeDraft("test-repo", "notes.txt", {
				text: DRAFT,
				baseHash: hashText(MODIFIED.file),
			});
		});

		test("offers no targets and no Stage until the offer is answered", async () => {
			const { container, view } = await renderForPicking();
			await screen.findByRole("button", { name: "Restore" });
			await waitFor(() => {
				expect(container.querySelector(".cm-changedLine")).not.toBeNull();
			});

			expect(pickTargets(container)).toEqual([]);
			// Restoring the draft would replace the lines a selection names.
			selectLines(view, 2);
			expect(
				greyed(await screen.findByRole("button", { name: "Stage selection" })),
			).toBe(true);

			fireEvent.click(screen.getByRole("button", { name: "Discard" }));

			await waitFor(() => {
				expect(pickTargets(container).length).toBe(4);
			});
			await enabledButton("Stage selection");
		});

		test("restoring it edits the buffer in place, as typing would", async () => {
			const { container, view } = await renderForPicking();
			await screen.findByRole("button", { name: "Restore" });
			// The cursor sits on line 4, past the line the draft changes.
			const cursor = view.state.doc.line(4).from + 1;
			act(() => {
				view.dispatch({ selection: { anchor: cursor } });
			});

			fireEvent.click(screen.getByRole("button", { name: "Restore" }));

			await screen.findByText("Unsaved changes");
			expect(view.state.doc.toString()).toBe(DRAFT);
			expect(view.state.selection.main.head).toBe(cursor);
			await waitFor(() => {
				expect(
					contentLine(container, 3).classList.contains("cm-changedLine"),
				).toBe(true);
			});
			// Staging acts on the file as saved, so Save stands in for it.
			await enabledButton("Save");
			expect(
				screen.queryByRole("button", { name: /^Stage (selection|file|\d)/ }) ===
					null,
			).toBe(true);
		});
	});

	test("waits for the refetched context after a save rather than reporting a mismatch", async () => {
		const { container, view } = await renderForPicking({ onSaved: () => {} });
		globalThis.fetch = (async (_input: string, init?: RequestInit) =>
			init?.method === "PUT"
				? new Response(JSON.stringify({ mtimeMs: 2 }), {
						headers: { "Content-Type": "application/json" },
					})
				: new Response(MODIFIED.file, {
						headers: { "x-file-mtime-ms": "1" },
					})) as unknown as typeof fetch;

		act(() => {
			view.dispatch({
				changes: { from: view.state.doc.length, insert: "f\n" },
			});
		});
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});

		// The page has yet to refetch git's diff, which the save has outdated.
		expect(container.querySelector(".text-file-editor-notice") === null).toBe(
			true,
		);
	});

	test("the staged view is read-only, asks for no keyboard, and unstages the picked lines", async () => {
		const { container, view, requests } = await renderForPicking({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});

		// Editable content, so Chrome on Android selects in it by touch as it
		// does on the working tree's side.
		expect(view.contentDOM.getAttribute("contenteditable")).toBe("true");
		expect(view.contentDOM.getAttribute("inputmode")).toBe("none");
		expect(view.contentDOM.getAttribute("aria-readonly")).toBe("true");
		expect(view.state.readOnly).toBe(true);

		await tap(container, 4);

		fireEvent.click(await enabledButton("Unstage 1 line"));
		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[4, 4]],
			context: { head: false },
		});
	});

	test("leaves a cursor at the end of the selection once the picked lines are unstaged", async () => {
		const { container, view, requests } = await renderForPicking({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});
		selectLines(view, 1, 2);
		await tap(container, 4);

		fireEvent.click(await enabledButton("Unstage 1 line"));

		await waitFor(() => {
			expect(view.state.selection.main.empty).toBe(true);
		});
		expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
		expect(requests[0]).toEqual({
			path: "notes.txt",
			ranges: [[4, 4]],
			context: { head: false },
		});
		expect(
			screen.queryByRole("button", { name: "Unstage selection" }),
		).toBeNull();
	});

	test("offers no Unstage for the cursor's line, only for a pick", async () => {
		const { container, view } = await renderForPicking({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});
		await waitFor(() => {
			expect(pickTargets(container).length).toBe(4);
		});

		// A cursor names nothing to unstage, even on a changed line.
		act(() => {
			view.dispatch({ selection: { anchor: view.state.doc.line(4).from } });
		});
		expect(
			screen.queryByRole("button", { name: /^Unstage (selection|\d)/ }) ===
				null,
		).toBe(true);

		await tap(container, 4);
		await enabledButton("Unstage 1 line");
	});
});

describe("change strips", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	// Line 2 is modified, lines 5 and 6 are added, and "g" is deleted outright,
	// so its deletion anchors to the unchanged "h" on line 9.
	const THREE_CHANGES = {
		file: "a\nB\nc\nd\nX\nY\ne\nf\nh\n",
		comparison: "a\nb\nc\nd\ne\nf\ng\nh\n",
		diff: "@@ -1,8 +1,9 @@\n a\n-b\n+B\n c\n d\n+X\n+Y\n e\n f\n-g\n h\n",
	};

	// With `hold` set, each POST waits for `release`, so a test can look at the
	// editor while a stage is in flight.
	function mockFetch(file: string, hold: boolean) {
		const requests: { url: string; body: unknown }[] = [];
		const pending: (() => void)[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				requests.push({ url: input, body: JSON.parse(init.body as string) });
				if (hold) {
					await new Promise<void>((resolve) => pending.push(resolve));
				}
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(file, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;
		return {
			requests,
			release: () => {
				for (const resolve of pending.splice(0)) resolve();
			},
		};
	}

	const baseProps = {
		filePath: "notes.txt",
		repo: "test-repo",
		comparisonContent: THREE_CHANGES.comparison,
		changeType: "modified" as const,
	};

	async function renderWithStrips(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		{ hold = false, file = THREE_CHANGES.file } = {},
	) {
		const { requests, release } = mockFetch(file, hold);
		const { container, rerender } = render(
			<TextFileEditor
				{...baseProps}
				changeDiff={THREE_CHANGES.diff}
				onStaged={() => {}}
				{...props}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return { container, rerender, view, requests, release };
	}

	function strips(container: HTMLElement) {
		return [...container.querySelectorAll(".cm-changeStrip")].map((strip) => [
			strip.querySelector(".cm-changeStripLabel")?.textContent,
			strip.querySelector("button")?.textContent,
		]);
	}

	function stripStates(container: HTMLElement) {
		return [...container.querySelectorAll(".cm-changeStrip")].map((strip) => [
			strip.querySelector(".cm-changeStripLabel")?.textContent,
			strip.querySelector("button")?.getAttribute("aria-disabled") === "true"
				? "disabled"
				: "enabled",
		]);
	}

	test("draws a strip above each change, naming its first line", async () => {
		const { container } = await renderWithStrips();

		await waitFor(() => {
			expect(strips(container)).toEqual([
				["Line 2", "Stage"],
				["Line 5", "Stage"],
				["Line 9", "Stage"],
			]);
		});
		// A modified line's strip sits above its deleted lines too.
		expect(
			container
				.querySelector(".cm-changeStrip")
				?.nextElementSibling?.classList.contains("cm-deletedChunk"),
		).toBe(true);
	});

	test("stages a change whole, naming the diff it comes from", async () => {
		const blobs = `${"a".repeat(40)}..${"b".repeat(40)}`;
		const { requests } = await renderWithStrips({
			changeDiff: `diff --git a/notes.txt b/notes.txt\nindex ${blobs} 100644\n--- a/notes.txt\n+++ b/notes.txt\n${THREE_CHANGES.diff}`,
		});

		fireEvent.click(await enabledButton("Stage the change at line 5"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].url).toContain("/api/git/stage");
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[5, 6]],
			expectedBlobs: blobs,
		});
	});

	test("stages a deletion with the line below it", async () => {
		const { requests } = await renderWithStrips();

		fireEvent.click(await enabledButton("Stage the change at line 9"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[9, 9]],
			context: { head: false },
		});
	});

	test("stages a deletion and the addition below its unchanged anchor together", async () => {
		// git anchors the deletion of "b" to the unchanged "c", and "X" is added
		// just below it, so the two read as one change.
		const { container, requests } = await renderWithStrips(
			{
				comparisonContent: "a\nb\nc\nd\n",
				changeDiff: "@@ -1,4 +1,4 @@\n a\n-b\n c\n+X\n d\n",
			},
			{ file: "a\nc\nX\nd\n" },
		);

		await waitFor(() => {
			expect(strips(container)).toEqual([["Line 2", "Stage"]]);
		});
		fireEvent.click(await enabledButton("Stage the change at line 2"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[2, 3]],
			context: { head: false },
		});
	});

	test("drops the picks within the change it stages, and keeps the rest", async () => {
		const { container, requests } = await renderWithStrips();
		await tap(container, 2);
		await tap(container, 5);
		await screen.findByRole("button", { name: "Stage 2 lines" });

		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 2"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: false },
		});
		expect(await enabledButton("Stage 1 line")).toBeDefined();
	});

	test("reads Stage Lines only for a change with lines picked within it", async () => {
		const { container } = await renderWithStrips();
		await enabledButton("Stage the change at line 5");

		await tap(container, 6);

		await waitFor(() => {
			expect(strips(container)).toEqual([
				["Line 2", "Stage"],
				["Line 5", "Stage Lines"],
				["Line 9", "Stage"],
			]);
		});

		await tap(container, 6);

		await waitFor(() => {
			expect(strips(container)).toEqual([
				["Line 2", "Stage"],
				["Line 5", "Stage"],
				["Line 9", "Stage"],
			]);
		});
	});

	test("stages only the picked lines of its change", async () => {
		const { container, requests } = await renderWithStrips();
		await tap(container, 2);
		await tap(container, 6);
		await screen.findByRole("button", { name: "Stage 2 lines" });

		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
		expect(await enabledButton("Stage 1 line")).toBeDefined();
	});

	test("stages only the selected lines of its change, and gives the selection up for a cursor", async () => {
		let staged = 0;
		const { container, view, requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});
		await enabledButton("Stage the change at line 5");
		// From the unchanged line 4 to line 5, so the selection holds one of the
		// change's two lines.
		selectLines(view, 4, 5);

		await waitFor(() => {
			expect(strips(container)).toEqual([
				["Line 2", "Stage"],
				["Line 5", "Stage Lines"],
				["Line 9", "Stage"],
			]);
		});
		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(staged).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[5, 5]],
			context: { head: false },
		});
		expect(view.state.selection.main.empty).toBe(true);
	});

	test("ignores the second tap of a double tap, which would stage lines nobody chose", async () => {
		let staged = 0;
		const { container, requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});
		await enabledButton("Stage the change at line 5");
		await tap(container, 5);

		const button = await enabledButton(
			"Stage the selected lines of the change at line 5",
		);
		fireEvent.click(button);
		await waitFor(() => {
			expect(staged).toBe(1);
		});

		// The same button, now acting on the whole change.
		const whole = await enabledButton("Stage the change at line 5");
		expect(whole).toBe(button);
		fireEvent.click(whole);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(requests.length).toBe(1);

		// A later tap is a tap of its own.
		await new Promise((resolve) => setTimeout(resolve, 450));
		fireEvent.click(whole);
		await waitFor(() => {
			expect(requests.length).toBe(2);
		});
	});

	test("keeps a selection that holds another change's lines, so that change's strip still acts on them alone", async () => {
		let staged = 0;
		const { container, view, requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});
		await enabledButton("Stage the change at line 5");
		selectLines(view, 2, 5);
		const selection = view.state.selection;

		await waitFor(() => {
			expect(strips(container).map(([, button]) => button)).toEqual([
				"Stage Lines",
				"Stage Lines",
				"Stage",
			]);
		});
		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 2"),
		);

		await waitFor(() => {
			expect(staged).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: false },
		});
		expect(view.state.selection.eq(selection)).toBe(true);
		expect(strips(container)[1]).toEqual(["Line 5", "Stage Lines"]);
	});

	test("takes picks over a selection in the same change", async () => {
		const { container, view, requests } = await renderWithStrips();
		await enabledButton("Stage the change at line 5");
		await tap(container, 6);
		selectLines(view, 5);

		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
	});

	test("takes a pick in one change and a selection in another each for its own strip", async () => {
		const { container, view, requests } = await renderWithStrips();
		await enabledButton("Stage the change at line 5");
		await tap(container, 2);
		selectLines(view, 6);

		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
		expect(await enabledButton("Stage 1 line")).toBeDefined();
	});

	test("reads Stage Lines over Stage File for a selection in an untracked file", async () => {
		const { container, view, requests } = await renderWithStrips(
			{
				comparisonContent: "",
				changeType: "untracked",
				changeDiff: "@@ -0,0 +1,3 @@\n+a\n+b\n+c\n",
			},
			{ file: "a\nb\nc\n" },
		);
		await waitFor(() => {
			expect(strips(container)).toEqual([["Line 1", "Stage File"]]);
		});
		selectLines(view, 2);

		await waitFor(() => {
			expect(strips(container)).toEqual([["Line 1", "Stage Lines"]]);
		});
		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 1"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toMatchObject({
			ranges: [[2, 2]],
			untracked: true,
		});
	});

	// Each strip's "and Next" button, by what it says and what it does.
	function moveOnButtons(container: HTMLElement) {
		return [...container.querySelectorAll(".cm-changeStrip")].map((strip) => {
			const next = strip.querySelector(".cm-changeStripNextButton");
			return next && [next.textContent, next.getAttribute("aria-label")];
		});
	}

	test("offers Stage and Next beside each change's Stage, acting on the same lines", async () => {
		const { container, view } = await renderWithStrips();
		await waitFor(() => {
			expect(moveOnButtons(container)).toEqual([
				["Stage and Next", "Stage and Next: the change at line 2"],
				["Stage and Next", "Stage and Next: the change at line 5"],
				["Stage and Next", "Stage and Next: the change at line 9"],
			]);
		});

		selectLines(view, 6);

		// Its label stays as it is, so nothing in the strip moves.
		await waitFor(() => {
			expect(moveOnButtons(container)[1]).toEqual([
				"Stage and Next",
				"Stage and Next: the selected lines of the change at line 5",
			]);
		});
	});

	test("offers no Stage and Next above an untracked file, which is one change", async () => {
		const { container } = await renderWithStrips(
			{
				comparisonContent: "",
				changeType: "untracked",
				changeDiff: "@@ -0,0 +1,3 @@\n+a\n+b\n+c\n",
			},
			{ file: "a\nb\nc\n" },
		);

		await waitFor(() => {
			expect(strips(container)).toEqual([["Line 1", "Stage File"]]);
		});
		expect(moveOnButtons(container)).toEqual([null]);
	});

	test("unstages only the selected lines of its change, and gives the selection up for a cursor", async () => {
		const { view, requests } = await renderWithStrips({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});
		await enabledButton("Unstage the change at line 5");
		selectLines(view, 6);

		fireEvent.click(
			await enabledButton("Unstage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(view.state.selection.main.empty).toBe(true);
		});
		expect(requests[0].url).toContain("/api/git/unstage");
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
	});

	test("ignores the second tap of a double tap on a selection's lines", async () => {
		let staged = 0;
		const { view, requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});
		await enabledButton("Stage the change at line 5");
		selectLines(view, 5);

		fireEvent.click(
			await enabledButton("Stage the selected lines of the change at line 5"),
		);
		await waitFor(() => {
			expect(staged).toBe(1);
		});
		fireEvent.click(await enabledButton("Stage the change at line 5"));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(requests.length).toBe(1);
	});

	test("ignores the second tap of a double tap when unstaging", async () => {
		let unstaged = 0;
		const { container, requests } = await renderWithStrips({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {
				unstaged += 1;
			},
		});
		await enabledButton("Unstage the change at line 5");
		await tap(container, 5);

		fireEvent.click(
			await enabledButton("Unstage the selected lines of the change at line 5"),
		);
		await waitFor(() => {
			expect(unstaged).toBe(1);
		});
		fireEvent.click(await enabledButton("Unstage the change at line 5"));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(requests.length).toBe(1);
	});

	test("takes taps straight after staging a whole change", async () => {
		let staged = 0;
		const { requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});

		fireEvent.click(await enabledButton("Stage the change at line 5"));
		await waitFor(() => {
			expect(staged).toBe(1);
		});
		fireEvent.click(await enabledButton("Stage the change at line 2"));

		await waitFor(() => {
			expect(requests.length).toBe(2);
		});
	});

	test("keeps a selection that holds another change's lines when unstaging", async () => {
		let unstaged = 0;
		const { view, requests } = await renderWithStrips({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {
				unstaged += 1;
			},
		});
		await enabledButton("Unstage the change at line 5");
		selectLines(view, 2, 5);
		const selection = view.state.selection;

		fireEvent.click(
			await enabledButton("Unstage the selected lines of the change at line 2"),
		);

		await waitFor(() => {
			expect(unstaged).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[2, 2]],
			context: { head: false },
		});
		expect(view.state.selection.eq(selection)).toBe(true);
	});

	test("reads Stage for a selection that holds none of its change's lines", async () => {
		const { container, view } = await renderWithStrips();
		await enabledButton("Stage the change at line 5");

		selectLines(view, 3, 4);

		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(strips(container).map(([, button]) => button)).toEqual([
			"Stage",
			"Stage",
			"Stage",
		]);
	});

	test("unstages only the picked lines of its change", async () => {
		const { container, requests } = await renderWithStrips({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});
		await enabledButton("Unstage the change at line 5");
		await tap(container, 6);

		await waitFor(() => {
			expect(strips(container)[1]).toEqual(["Line 5", "Unstage Lines"]);
		});
		fireEvent.click(
			await enabledButton("Unstage the selected lines of the change at line 5"),
		);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].url).toContain("/api/git/unstage");
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
	});

	test("leaves the selection as it is", async () => {
		let staged = 0;
		const { view } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});
		selectLines(view, 1, 2);
		const selection = view.state.selection;

		fireEvent.click(await enabledButton("Stage the change at line 5"));

		await waitFor(() => {
			expect(staged).toBe(1);
		});
		expect(view.state.selection.eq(selection)).toBe(true);
	});

	test("follows its change when the context is refetched", async () => {
		const { container, rerender, requests } = await renderWithStrips();
		await enabledButton("Stage the change at line 5");

		// "X" has been staged, so the change at line 5 is now "Y" on line 6.
		rerender(
			<TextFileEditor
				{...baseProps}
				comparisonContent={"a\nb\nc\nd\nX\ne\nf\ng\nh\n"}
				changeDiff={
					"@@ -1,9 +1,9 @@\n a\n-b\n+B\n c\n d\n X\n+Y\n e\n f\n-g\n h\n"
				}
				onStaged={() => {}}
			/>,
		);
		await waitFor(() => {
			expect(strips(container).map(([label]) => label)).toEqual([
				"Line 2",
				"Line 6",
				"Line 9",
			]);
		});

		fireEvent.click(await enabledButton("Stage the change at line 6"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[6, 6]],
			context: { head: false },
		});
	});

	test("stages after the language support loads", async () => {
		const { language } = await import("@codemirror/language");
		const { view, requests } = await renderWithStrips({
			filePath: "notes.md",
		});
		// The language support is added once the editor is built.
		await waitFor(() => {
			expect(view.state.facet(language) !== null).toBe(true);
		});

		fireEvent.click(await enabledButton("Stage the change at line 5"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.md",
			ranges: [[5, 6]],
			context: { head: false },
		});
	});

	// The first strip, its label and its Stage button.
	async function stripTargets() {
		const button = await enabledButton("Stage the change at line 2");
		const strip = button.closest(".cm-changeStrip");
		const label = strip?.querySelector(".cm-changeStripLabel");
		if (!strip || !label) throw new Error("no change strip");
		return { strip, label, button };
	}

	test("swallows a press on a strip, and takes focus from the editor while the keyboard is down", async () => {
		const { view } = await renderWithStrips();
		const targets = await stripTargets();

		// The press is swallowed while the editor does not have focus too.
		for (const target of Object.values(targets)) {
			expect(fireEvent.mouseDown(target)).toBe(false);
		}

		// A tap while the editor has focus would raise the keyboard. The
		// selection outlasts the focus.
		expect(pressesInEditor(view, targets)).toEqual([
			{ name: "strip", swallowed: true, focused: false, selectionKept: true },
			{ name: "label", swallowed: true, focused: false, selectionKept: true },
			{ name: "button", swallowed: true, focused: false, selectionKept: true },
		]);
	});

	test("swallows a press on a strip, and keeps focus in the editor while the keyboard is up", async () => {
		const { view, requests } = await renderWithStrips();
		const targets = await stripTargets();
		raiseKeyboard();

		// Losing focus would lower the keyboard.
		expect(pressesInEditor(view, targets)).toEqual([
			{ name: "strip", swallowed: true, focused: true, selectionKept: true },
			{ name: "label", swallowed: true, focused: true, selectionKept: true },
			{ name: "button", swallowed: true, focused: true, selectionKept: true },
		]);

		// The tap that follows the press still stages the change.
		fireEvent.click(targets.button);
		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(document.activeElement === view.contentDOM).toBe(true);
	});

	test("disables the strips while a stage is in flight", async () => {
		const { container, release, requests } = await renderWithStrips(
			{},
			{ hold: true },
		);

		fireEvent.click(await enabledButton("Stage the change at line 2"));

		await waitFor(() => {
			expect(stripStates(container).map(([, state]) => state)).toEqual([
				"disabled",
				"disabled",
				"disabled",
			]);
		});
		// A disabled strip still swallows the press, and its button does nothing.
		const other = screen.getByRole("button", {
			name: "Stage the change at line 5",
		});
		expect(fireEvent.mouseDown(other)).toBe(false);
		fireEvent.click(other);
		expect(requests.length).toBe(1);
		// So are the "and Next" buttons beside them.
		const moveOn = [...container.querySelectorAll(".cm-changeStripNextButton")];
		expect(moveOn.map((button) => greyed(button))).toEqual([true, true, true]);
		fireEvent.click(moveOn[1]);
		expect(requests.length).toBe(1);

		act(() => release());
		await enabledButton("Stage the change at line 5");
		await enabledButton("Stage and Next: the change at line 5");
	});

	test("ignores the second tap of a double tap on Stage and Next, which can bring the next change's strip under it", async () => {
		let staged = 0;
		const { view, requests } = await renderWithStrips({
			onStaged: () => {
				staged += 1;
			},
		});

		fireEvent.click(
			await enabledButton("Stage and Next: the change at line 2"),
		);
		await waitFor(() => {
			expect(staged).toBe(1);
		});

		expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(
			5,
		);
		const next = await enabledButton("Stage and Next: the change at line 5");
		fireEvent.click(next);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(requests.length).toBe(1);

		// A later tap is a tap of its own.
		await new Promise((resolve) => setTimeout(resolve, 450));
		fireEvent.click(next);
		await waitFor(() => {
			expect(requests.length).toBe(2);
		});
	});

	test("keeps its strips in place, disabled, while git's diff does not describe the buffer", async () => {
		const { container, rerender, view, requests } = await renderWithStrips({
			changeDiff: null,
		});
		await enabledButton("Next change");
		// Only git's diff names lines that staging acts on.
		expect(strips(container)).toEqual([]);

		const withDiff = (changeDiff: string | null) =>
			rerender(
				<TextFileEditor
					{...baseProps}
					changeDiff={changeDiff}
					onStaged={() => {}}
				/>,
			);
		withDiff(THREE_CHANGES.diff);
		await enabledButton("Stage the change at line 5");

		// Refetching the context, as after a stage, leaves them where they are.
		withDiff(null);
		await waitFor(() => {
			expect(stripStates(container)).toEqual([
				["Line 2", "disabled"],
				["Line 5", "disabled"],
				["Line 9", "disabled"],
			]);
		});
		withDiff(THREE_CHANGES.diff);
		await enabledButton("Stage the change at line 5");

		// Unsaved edits move them with the text below them, and start no new
		// ones.
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x\n" } });
		});
		await screen.findByRole("button", { name: "Save" });
		expect(stripStates(container)).toEqual([
			["Line 3", "disabled"],
			["Line 6", "disabled"],
			["Line 10", "disabled"],
		]);
		fireEvent.click(
			screen.getByRole("button", { name: "Stage the change at line 6" }),
		);
		expect(requests.length).toBe(0);
	});

	test("draws one strip above an untracked file, which stages all of it", async () => {
		const { container, view, requests } = await renderWithStrips(
			{
				changeType: "untracked",
				comparisonContent: NEW_FILE.comparison,
				changeDiff: NEW_FILE.diff,
			},
			{ file: NEW_FILE.file },
		);

		await waitFor(() => {
			expect(strips(container)).toEqual([["Line 1", "Stage File"]]);
		});
		const strip = container.querySelector(".cm-changeStrip") as HTMLElement;
		// The press takes focus from the editor, so it raises no keyboard.
		act(() => view.focus());
		expect(fireEvent.mouseDown(strip)).toBe(false);
		expect(document.activeElement === view.contentDOM).toBe(false);

		fireEvent.click(await enabledButton("Stage File"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			context: { head: false },
			ranges: [[1, 3]],
			expectedBlobs: NEW_FILE_BLOBS,
			untracked: true,
		});
	});

	test("draws no strips without a Stage", async () => {
		for (const props of [
			{ onStaged: undefined },
			{ readOnly: true, readOnlyLabel: "Writes are off" },
		]) {
			const { container } = await renderWithStrips(props);
			await enabledButton("Next change");

			expect(strips(container)).toEqual([]);
			cleanup();
		}
	});

	test("unstages a change whole from the staged view", async () => {
		const { container, requests } = await renderWithStrips({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});

		await waitFor(() => {
			expect(strips(container).map(([, button]) => button)).toEqual([
				"Unstage",
				"Unstage",
				"Unstage",
			]);
		});
		fireEvent.click(await enabledButton("Unstage the change at line 5"));

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		expect(requests[0].url).toContain("/api/git/unstage");
		expect(requests[0].body).toEqual({
			path: "notes.txt",
			ranges: [[5, 6]],
			context: { head: false },
		});
	});
});

describe("word marks", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	function markedWords(container: HTMLElement, scope: string) {
		return [...container.querySelectorAll(`${scope} .cm-changedWord`)].map(
			(word) => word.textContent,
		);
	}

	test("marks a modified line's changed words, in the line and in its deleted text", async () => {
		globalThis.fetch = (async () =>
			new Response("the quick red fox\nsame\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"the quick brown fox\nsame\n"}
				changeDiff={
					"@@ -1,2 +1,2 @@\n-the quick brown fox\n+the quick red fox\n same\n"
				}
				changeType="modified"
			/>,
		);

		await waitFor(() => {
			expect(markedWords(container, ".cm-line")).toEqual(["red"]);
			expect(markedWords(container, ".cm-deletedChunk")).toEqual(["brown"]);
		});

		// Unsaved edits are marked the same way.
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		act(() => {
			view.dispatch({ changes: { from: 10, to: 13, insert: "green" } });
		});
		await waitFor(() => {
			expect(markedWords(container, ".cm-line")).toEqual(["green"]);
		});
	});
});

describe("bar", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	// Lines 2 and 4 are modified.
	async function renderBar(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		respond: () => Promise<Response> = async () =>
			new Response(JSON.stringify({ files: [] }), {
				headers: { "Content-Type": "application/json" },
			}),
	) {
		const writes: string[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "POST") return respond();
			if (init?.method) writes.push(`${init.method} ${input}`);
			return new Response("a\nB\nc\nD\ne\n", {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;
		const editor = (
			more: Partial<Parameters<typeof TextFileEditor>[0]> = {},
		) => (
			<TextFileEditor
				filePath="docs/notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\nd\ne\n"}
				changeDiff={"@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n-d\n+D\n e\n"}
				changeType="modified"
				onStaged={() => {}}
				{...props}
				{...more}
			/>
		);
		const { container, rerender } = render(editor());
		await enabledButton("Next change");

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return {
			container,
			view,
			writes,
			// Renders the editor again with these props in place of the first.
			rerender: (more: Partial<Parameters<typeof TextFileEditor>[0]>) =>
				rerender(editor(more)),
		};
	}

	function action(container: HTMLElement) {
		const found = container.querySelector(".text-file-editor-action");
		if (!found) throw new Error("no main action");
		return found;
	}

	function openMenu() {
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		return screen.getByRole("menu");
	}

	test("holds Back, the file's name, the main action, the change controls and the menu, in that order", async () => {
		let backs = 0;
		const { container } = await renderBar({
			onBack: () => {
				backs += 1;
			},
			backLabel: "Back to file list",
			fileAction: { label: "Stage file", onClick: () => {} },
		});

		expect(barButtons(container)).toEqual([
			"Back to file list",
			"notes.txt",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);
		expect(barStatus(container)).toBe("");

		fireEvent.click(screen.getByRole("button", { name: "Back to file list" }));
		expect(backs).toBe(1);
	});

	test("offers the action on the whole file in the menu, and keeps it out of the bar", async () => {
		let clicks: (number | null)[] = [];
		const fileAction = {
			label: "Stage file",
			onClick: (mtimeMs: number | null) => {
				clicks.push(mtimeMs);
			},
		};
		// The working tree falls back to Save, greyed out, and the staged side
		// to Unstage, greyed out, as each does without an action on the whole
		// file.
		for (const [props, label, main] of [
			[{}, "Stage file", "Save"],
			[
				{ staged: true, onStaged: undefined, onUnstaged: () => {} },
				"Unstage file",
				"Unstage",
			],
		] as const) {
			clicks = [];
			const { container } = await renderBar({
				...props,
				fileAction: { ...fileAction, label },
			});

			expect(barButtons(container)).toEqual([
				"notes.txt",
				main,
				"Previous change",
				"Next change",
				"More actions",
			]);
			expect(screen.queryByRole("button", { name: label }) === null).toBe(true);
			expect(greyed(action(container))).toBe(true);

			// It acts on the text on screen, named by its modification time, and
			// closes the menu.
			fireEvent.click(await enabledMenuItem(label));
			expect(clicks).toEqual([1]);
			expect(screen.queryByRole("menu") === null).toBe(true);
			cleanup();
		}
	});

	test("names the side under the file's name, with any status after it", async () => {
		const { container, view } = await renderBar();
		const side = () =>
			container.querySelector(".text-file-editor-name-side")?.textContent;
		expect(side()).toBe("Unstaged");

		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});
		await waitFor(() => {
			expect(side()).toBe("UnstagedUnsaved changes");
		});
		expect(barStatus(container)).toBe("Unsaved changes");
		cleanup();

		const staged = await renderBar({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
			readOnly: true,
			readOnlyLabel: "Writes are off",
		});
		expect(
			staged.container.querySelector(".text-file-editor-name-side")
				?.textContent,
		).toBe("StagedWrites are off");
	});

	test("switches to the other side from the file's name, which is greyed out while that side has nothing", async () => {
		let shown = 0;
		const show = () => {
			shown += 1;
		};
		const { container } = await renderBar({
			otherSide: { available: true, show },
		});
		const name = container.querySelector(".text-file-editor-name");
		if (!name) throw new Error("no name");
		expect(name.tagName).toBe("BUTTON");
		expect(greyed(name)).toBe(false);
		fireEvent.click(name);
		expect(shown).toBe(1);
		cleanup();

		const other = await renderBar({ otherSide: { available: false, show } });
		const greyedName = other.container.querySelector(".text-file-editor-name");
		if (!greyedName) throw new Error("no name");
		expect(greyed(greyedName)).toBe(true);
		fireEvent.click(greyedName);
		expect(shown).toBe(1);
	});

	describe("with the on-screen keyboard", () => {
		// The main action, the change controls and the menu, with the menu's
		// items once it is open.
		function presses(container: HTMLElement) {
			return [
				action(container),
				screen.getByRole("button", { name: "Previous change" }),
				screen.getByRole("button", { name: "Next change" }),
				screen.getByRole("button", { name: "More actions" }),
				...screen.queryAllByRole("menuitem"),
			];
		}

		// fireEvent returns false when a handler prevented the default.
		function pressesPrevented(container: HTMLElement) {
			return presses(container).map((control) => [
				control.getAttribute("aria-label") ?? control.textContent,
				!fireEvent.mouseDown(control),
			]);
		}

		test("keeps focus in the editor through a press while the keyboard is up, so it stays up", async () => {
			const { container, view } = await renderBar({
				fileAction: { label: "Stage file", onClick: () => {} },
			});
			act(() => view.focus());
			act(() => {
				view.dispatch({
					changes: { from: 1, insert: "x" },
					selection: { anchor: 2 },
					userEvent: "input.type",
				});
			});
			await enabledButton("Save");
			raiseKeyboard();
			const selection = view.state.selection;

			expect(pressesPrevented(container)).toEqual([
				["Save", true],
				["Previous change", true],
				["Next change", true],
				["More actions", true],
			]);
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));
			expect(pressesPrevented(container).slice(4)).toEqual([
				["Undo", true],
				["Redo", true],
				["Reload", true],
				["Clear picks", true],
				["Stage file", true],
			]);
			expect(document.activeElement === view.contentDOM).toBe(true);
			expect(view.state.selection.eq(selection)).toBe(true);
		});

		test("keeps focus through a press on a greyed-out control too", async () => {
			const { container, view } = await renderBar({
				fileAction: { label: "Stage file", onClick: () => {}, disabled: true },
			});
			act(() => view.focus());
			raiseKeyboard();
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));

			expect(greyed(action(container))).toBe(true);
			expect(greyed(screen.getByRole("menuitem", { name: "Undo" }))).toBe(true);
			expect(greyed(screen.getByRole("menuitem", { name: "Stage file" }))).toBe(
				true,
			);
			expect(pressesPrevented(container)).toEqual([
				["Save", true],
				["Previous change", true],
				["Next change", true],
				["More actions", true],
				["Undo", true],
				["Redo", true],
				["Reload", true],
				["Clear picks", true],
				["Stage file", true],
			]);
		});

		test("keeps focus in the editor through a tap on the action on the whole file while the keyboard is up", async () => {
			let clicks = 0;
			const { view } = await renderBar({
				fileAction: {
					label: "Stage file",
					onClick: () => {
						clicks += 1;
					},
				},
			});
			act(() => view.focus());
			raiseKeyboard();
			const more = screen.getByRole("button", { name: "More actions" });
			expect(fireEvent.mouseDown(more)).toBe(false);
			fireEvent.click(more);
			const item = screen.getByRole("menuitem", { name: "Stage file" });

			expect(fireEvent.mouseDown(item)).toBe(false);
			fireEvent.click(item);

			expect(clicks).toBe(1);
			expect(screen.queryByRole("menu") === null).toBe(true);
			expect(document.activeElement === view.contentDOM).toBe(true);
		});

		test("lets a press take focus from the editor while the keyboard is down, so it stays down", async () => {
			const { container, view } = await renderBar({
				fileAction: { label: "Stage file", onClick: () => {} },
			});
			act(() => view.focus());
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));

			expect(pressesPrevented(container).map(([name]) => name)).toContain(
				"Stage file",
			);
			expect(
				pressesPrevented(container).every(([, prevented]) => !prevented),
			).toBe(true);
		});

		test("leaves a press alone while the editor does not have focus", async () => {
			const { container } = await renderBar();
			raiseKeyboard();
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));

			expect(
				pressesPrevented(container).every(([, prevented]) => !prevented),
			).toBe(true);
		});

		test("keeps focus through a press on the file's name only while there is no side to switch to", async () => {
			function name(container: HTMLElement) {
				const found = container.querySelector(".text-file-editor-name");
				if (!found) throw new Error("no name");
				return found;
			}

			// The other side has nothing to show, so the name is greyed out.
			const alone = await renderBar();
			act(() => alone.view.focus());
			expect(greyed(name(alone.container))).toBe(true);
			expect(fireEvent.mouseDown(name(alone.container))).toBe(true);
			raiseKeyboard();
			expect(fireEvent.mouseDown(name(alone.container))).toBe(false);
			expect(document.activeElement === alone.view.contentDOM).toBe(true);
			cleanup();

			// Switching hides this side's editor, so focus goes with the press,
			// and the keyboard with it.
			const paired = await renderBar({
				otherSide: { available: true, show: () => {} },
			});
			act(() => paired.view.focus());
			expect(fireEvent.mouseDown(name(paired.container))).toBe(true);
			lowerKeyboard();
			expect(fireEvent.mouseDown(name(paired.container))).toBe(true);
		});
	});

	test("shows the file action as the page gives it, greyed out in the menu while it does not apply", async () => {
		let clicks = 0;
		await renderBar({
			fileAction: {
				label: "Stage file",
				onClick: () => {
					clicks += 1;
				},
				disabled: true,
				title: "The server does not allow changes",
			},
		});
		const menu = openMenu();

		const stage = within(menu).getByRole("menuitem", { name: "Stage file" });
		expect(greyed(stage)).toBe(true);
		expect(stage.title).toBe("The server does not allow changes");
		// A tap on it does nothing, and leaves the menu open.
		fireEvent.click(stage);
		expect(clicks).toBe(0);
		expect(screen.queryByRole("menu") === null).toBe(false);
	});

	test("greys out the file action while the editor stages or unstages lines", async () => {
		let finish = () => {};
		const { container } = await renderBar(
			{ fileAction: { label: "Stage file", onClick: () => {} } },
			() =>
				new Promise<Response>((resolve) => {
					finish = () =>
						resolve(
							new Response(JSON.stringify({ files: [] }), {
								headers: { "Content-Type": "application/json" },
							}),
						);
				}),
		);
		await tap(container, 2);
		fireEvent.click(await enabledButton("Stage 1 line"));
		await screen.findByRole("button", { name: "Staging..." });

		const menu = openMenu();
		expect(
			greyed(within(menu).getByRole("menuitem", { name: "Stage file" })),
		).toBe(true);

		await act(async () => {
			finish();
		});
		await enabledMenuItem("Stage file");
	});

	test("offers a greyed-out Save when there is nothing else to do", async () => {
		const { container, writes } = await renderBar();

		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);
		const save = screen.getByRole("button", { name: "Save" });
		expect(greyed(save)).toBe(true);
		fireEvent.click(save);
		expect(writes).toEqual([]);
	});

	test("offers a greyed-out Unstage on the staged side when there is nothing else to do", async () => {
		let posts = 0;
		const { container } = await renderBar(
			{ staged: true, onStaged: undefined, onUnstaged: undefined },
			async () => {
				posts += 1;
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			},
		);

		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Unstage",
			"Previous change",
			"Next change",
			"More actions",
		]);
		const unstage = screen.getByRole("button", { name: "Unstage" });
		expect(greyed(unstage)).toBe(true);
		fireEvent.click(unstage);
		expect(posts).toBe(0);
	});

	test("relabels the staged side's Unstage for picked or selected lines, rather than adding a button", async () => {
		const { container, view } = await renderBar({
			staged: true,
			onStaged: undefined,
			onUnstaged: () => {},
		});
		const button = action(container);
		expect(button.textContent).toBe("Unstage");
		expect(greyed(button)).toBe(true);

		await tap(container, 2);
		await enabledButton("Unstage 1 line");
		expect(action(container)).toBe(button);
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Clear picks" }));
		await waitFor(() => {
			expect(button.textContent).toBe("Unstage");
		});
		expect(greyed(button)).toBe(true);
		selectLines(view, 2);
		await enabledButton("Unstage selection");
		expect(action(container)).toBe(button);
	});

	test("offers no line action for a bare cursor, even on a changed line", async () => {
		const { container, view } = await renderBar({
			fileAction: { label: "Stage file", onClick: () => {} },
		});

		act(() => {
			view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 1 } });
		});

		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);
	});

	test("offers Stage selection in the main action's place for a selection on a change", async () => {
		const { container, view } = await renderBar({
			fileAction: { label: "Stage file", onClick: () => {} },
		});

		selectLines(view, 2);

		await enabledButton("Stage selection");
		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Stage selection",
			"Previous change",
			"Next change",
			"More actions",
		]);

		// A selection of unchanged lines names nothing to stage.
		selectLines(view, 3);
		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);
	});

	test("offers the picked lines in the main action's place, and Clear picks in the menu", async () => {
		const { container } = await renderBar({
			fileAction: { label: "Stage file", onClick: () => {} },
		});

		const clearPicks = () =>
			within(openMenu()).getByRole("menuitem", { name: "Clear picks" });
		expect(greyed(clearPicks())).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));

		await tap(container, 2);
		await tap(container, 4);

		await enabledButton("Stage 2 lines");
		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Stage 2 lines",
			"Previous change",
			"Next change",
			"More actions",
		]);

		const clear = clearPicks();
		expect(greyed(clear)).toBe(false);
		// The action on the whole file stays on offer beside it.
		expect(greyed(screen.getByRole("menuitem", { name: "Stage file" }))).toBe(
			false,
		);
		fireEvent.click(clear);

		await waitFor(() => {
			expect(barButtons(container)).toEqual([
				"notes.txt",
				"Save",
				"Previous change",
				"Next change",
				"More actions",
			]);
		});
		expect(screen.queryByRole("menu")).toBeNull();
		expect(pickTargets(container).filter(([, , text]) => text === "✓")).toEqual(
			[],
		);
	});

	test("keeps one main action, at one width, whatever it offers", async () => {
		const { container, view } = await renderBar({
			fileAction: { label: "Stage file", onClick: () => {} },
		});
		const button = action(container);
		const count = container.querySelector(".text-file-editor-bar")?.children
			.length;

		await tap(container, 2);
		await enabledButton("Stage 1 line");
		await tap(container, 2);
		selectLines(view, 2);
		await enabledButton("Stage selection");
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});
		await enabledButton("Save");

		// The same button throughout, so nothing beside it moves.
		expect(action(container)).toBe(button);
		expect(
			container.querySelector(".text-file-editor-bar")?.children.length,
		).toBe(count);
		// Its width is set, not taken from its label.
		const css = readFileSync(
			resolve(import.meta.dir, "../components/TextFileEditor.css"),
			"utf-8",
		);
		const rule = /\.text-file-editor-action \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(rule).toMatch(/\swidth: var\(--file-action-width\);/);
		expect(rule).toMatch(/flex-shrink: 0;/);
		expect(rule).not.toMatch(/min-width|max-width/);
	});

	test("offers only Save while the buffer holds unsaved edits", async () => {
		const { container, view } = await renderBar({
			fileAction: { label: "Stage file", onClick: () => {} },
		});
		selectLines(view, 2);
		await enabledButton("Stage selection");

		act(() => {
			view.dispatch({
				changes: { from: view.state.doc.length, insert: "f\n" },
			});
		});

		await enabledButton("Save");
		expect(barStatus(container)).toBe("Unsaved changes");
		expect(barButtons(container)).toEqual([
			"notes.txt",
			"Save",
			"Previous change",
			"Next change",
			"More actions",
		]);
	});

	test("says so while the picked lines stage or unstage", async () => {
		for (const [props, label, busy] of [
			[{}, "Stage 1 line", "Staging..."],
			[
				{ staged: true, onStaged: undefined, onUnstaged: () => {} },
				"Unstage 1 line",
				"Unstaging...",
			],
		] as const) {
			let finish = () => {};
			const { container } = await renderBar(
				props,
				() =>
					new Promise<Response>((resolve) => {
						finish = () =>
							resolve(
								new Response(JSON.stringify({ files: [] }), {
									headers: { "Content-Type": "application/json" },
								}),
							);
					}),
			);

			await tap(container, 2);
			fireEvent.click(await enabledButton(label));

			const pending = await screen.findByRole("button", { name: busy });
			expect(greyed(pending)).toBe(true);

			await act(async () => {
				finish();
			});
			await waitFor(() => {
				expect(screen.queryByRole("button", { name: busy }) === null).toBe(
					true,
				);
			});
			cleanup();
		}
	});

	test("says so in the main action's place while the action on the whole file is under way", async () => {
		for (const [props, label, busy, lines, idle] of [
			[{}, "Stage file", "Staging...", "Stage 1 line", "Save"],
			[
				{ staged: true, onStaged: undefined, onUnstaged: () => {} },
				"Unstage file",
				"Unstaging...",
				"Unstage 1 line",
				"Unstage",
			],
		] as const) {
			const fileAction = { label, onClick: () => {} };
			const underWay = { ...fileAction, disabled: true, pending: true };
			const { container, rerender } = await renderBar({ ...props, fileAction });
			const main = () => barButtons(container)[1];
			const count = container.querySelector(".text-file-editor-bar")?.children
				.length;
			// The button there at rest says so, rather than one put in its place.
			const atRest = action(container);
			expect(main()).toBe(idle);

			rerender({ fileAction: underWay });
			expect(main()).toBe(busy);
			expect(action(container)).toBe(atRest);
			expect(greyed(action(container))).toBe(true);
			// The menu keeps the action's own name, greyed out.
			expect(
				greyed(within(openMenu()).getByRole("menuitem", { name: label })),
			).toBe(true);
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));

			rerender({ fileAction });
			expect(main()).toBe(idle);

			// Lines picked as it starts don't hide it, and the same button says
			// so, so nothing beside it moves.
			await tap(container, 2);
			const button = await enabledButton(lines);
			expect(atRest).toBe(button);
			rerender({ fileAction: underWay });
			expect(action(container)).toBe(button);
			expect(button.textContent).toBe(busy);
			expect(greyed(button)).toBe(true);
			expect(
				container.querySelector(".text-file-editor-bar")?.children.length,
			).toBe(count);

			rerender({ fileAction });
			await enabledButton(lines);
			cleanup();
		}
	});

	test("says so in the main action's place while it stages an untracked file whole", async () => {
		let finish = () => {};
		const { container } = await renderBar(
			{
				changeType: "untracked",
				comparisonContent: "",
				changeDiff: newFileDiff(
					"@@ -0,0 +1,5 @@",
					"+a",
					"+B",
					"+c",
					"+D",
					"+e",
				),
				onFileStaged: () => {},
			},
			() =>
				new Promise<Response>((resolve) => {
					finish = () =>
						resolve(
							new Response(JSON.stringify({ files: [] }), {
								headers: { "Content-Type": "application/json" },
							}),
						);
				}),
		);
		expect(barButtons(container)[1]).toBe("Save");

		fireEvent.click(await enabledMenuItem("Stage file"));

		const pending = await screen.findByRole("button", { name: "Staging..." });
		expect(greyed(pending)).toBe(true);
		expect(
			greyed(within(openMenu()).getByRole("menuitem", { name: "Stage file" })),
		).toBe(true);

		await act(async () => {
			finish();
		});
		await waitFor(() => {
			expect(barButtons(container)[1]).toBe("Save");
		});
	});

	test("has neither a side nor change controls for a file without sides", async () => {
		globalThis.fetch = (async () =>
			new Response("a\nb\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
		const { container } = render(
			<Editor
				filePath="docs/notes.txt"
				repo="test-repo"
				onBack={() => {}}
				backLabel="Back to file tree"
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		expect(barButtons(container)).toEqual([
			"Back to file tree",
			"notes.txt",
			"Save",
			"More actions",
		]);
		const name = container.querySelector(".text-file-editor-name");
		expect(name?.tagName).toBe("SPAN");
		expect(container.querySelector(".text-file-editor-name-side")).toBeNull();
	});
});

describe("refreshed change context", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function editorView(container: HTMLElement) {
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	test("redraws its decorations in place", async () => {
		globalThis.fetch = (async () =>
			new Response("a\nB\nc\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const { container, rerender } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine--added")).not.toBeNull();
		});
		const view = await editorView(container);

		// The change was staged, so the index now matches the buffer.
		rerender(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nB\nc\n"}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelector(".cm-changedLine")).toBeNull();
		});
		// Compared as a boolean, since printing two editor views on a mismatch
		// would take the test runner practically forever.
		expect((await editorView(container)) === view).toBe(true);
	});

	// Records every mismatch notice the editor draws from now on, however
	// briefly, and gives them once the observer has caught up.
	function watchNotices(container: HTMLElement) {
		const notices: string[] = [];
		const observer = new MutationObserver((records) => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (
						node instanceof HTMLElement &&
						node.classList.contains("text-file-editor-notice")
					) {
						notices.push(node.textContent ?? "");
					}
				}
			}
		});
		observer.observe(container, { childList: true, subtree: true });
		return async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
			observer.disconnect();
			return notices;
		};
	}

	const MISMATCH =
		"Git's diff doesn't match this file. Reload, or stage the whole file, from the ⋮ menu.";

	describe("after a save", () => {
		const COMPARISON = "a\nb\n";
		const BEFORE = "@@ -1,2 +1,2 @@\n a\n-b\n+B\n";
		// git's diff once the save has added a first line.
		const AFTER = "@@ -1,2 +1,3 @@\n+X\n a\n-b\n+B\n";

		// Opens a file whose second line is changed, adds a first line and
		// saves, and watches for mismatch notices from then on.
		async function save() {
			globalThis.fetch = (async (_input: string, init?: RequestInit) =>
				init?.method === "PUT"
					? new Response(JSON.stringify({ mtimeMs: 2 }), {
							headers: { "Content-Type": "application/json" },
						})
					: new Response("a\nB\n", {
							headers: { "x-file-mtime-ms": "1" },
						})) as unknown as typeof fetch;
			const props = {
				filePath: "notes.txt",
				repo: "test-repo",
				comparisonContent: COMPARISON,
				changeType: "modified" as const,
				onSaved: () => {},
				onStaged: () => {},
			};
			const { container, rerender } = render(
				<TextFileEditor {...props} changeDiff={BEFORE} />,
			);
			await waitFor(() => {
				expect(container.querySelector(".cm-content")).not.toBeNull();
			});
			const view = await editorView(container);
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "X\n" } });
			});
			fireEvent.click(await enabledButton("Save"));
			await waitFor(() => {
				expect(barStatus(container)).toBe("");
			});

			const drawn = watchNotices(container);
			const handOver = (diff: string | null, loading: boolean) => {
				rerender(
					<TextFileEditor
						{...props}
						changeDiff={diff}
						changeDiffLoading={loading}
					/>,
				);
			};
			return { container, view, handOver, drawn };
		}

		test("draws no mismatch while the refetched diff loads, nor once it lands", async () => {
			const { container, handOver, drawn } = await save();

			// The page starts the refetch, then hands over what it brought.
			handOver(null, true);
			handOver(AFTER, false);

			await waitFor(() => {
				expect(
					container.querySelectorAll(".cm-changedLine--added").length,
				).toBe(2);
			});
			expect(await drawn()).toEqual([]);
		});

		test("still reports a mismatch in the diff that lands", async () => {
			const { container, handOver } = await save();

			handOver(null, true);
			// A diff that leaves out the saved line, as when the file changed on
			// disk meanwhile.
			handOver(BEFORE, false);

			await waitFor(() => {
				expect(
					container.querySelector(".text-file-editor-notice")?.textContent,
				).toBe(MISMATCH);
			});
		});
	});

	describe("after a stage", () => {
		// The second line's change, unstaged, and once staged, which leaves the
		// working tree without unstaged changes.
		const UNSTAGED = {
			comparison: "a\nb\n",
			diff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
		};
		const STAGED = { comparison: "a\nB\n", diff: "" };

		// Opens a file whose second line is changed and unstaged, and watches
		// for mismatch notices from then on.
		async function open() {
			globalThis.fetch = (async () =>
				new Response("a\nB\n", {
					headers: { "x-file-mtime-ms": "1" },
				})) as unknown as typeof fetch;
			const props = {
				filePath: "notes.txt",
				repo: "test-repo",
				changeType: "modified" as const,
				onStaged: () => {},
			};
			const { container, rerender } = render(
				<TextFileEditor
					{...props}
					comparisonContent={UNSTAGED.comparison}
					changeDiff={UNSTAGED.diff}
				/>,
			);
			await waitFor(() => {
				expect(
					container.querySelector(".cm-changedLine--added"),
				).not.toBeNull();
			});
			const drawn = watchNotices(container);
			// Hands over the change context refetched after the stage a part at
			// a time: none, then the comparison, then git's diff.
			const refetch = (diff: string) => {
				rerender(
					<TextFileEditor
						{...props}
						comparisonContent={undefined}
						changeDiff={null}
						changeDiffLoading
					/>,
				);
				rerender(
					<TextFileEditor
						{...props}
						comparisonContent={STAGED.comparison}
						changeDiff={null}
						changeDiffLoading
					/>,
				);
				rerender(
					<TextFileEditor
						{...props}
						comparisonContent={STAGED.comparison}
						changeDiff={diff}
					/>,
				);
			};
			return { container, refetch, drawn };
		}

		test("draws no mismatch as the refetched context lands", async () => {
			const { container, refetch, drawn } = await open();

			refetch(STAGED.diff);

			await waitFor(() => {
				expect(container.querySelector(".cm-changedLine")).toBeNull();
			});
			expect(await drawn()).toEqual([]);
		});

		test("still reports a mismatch in the context that lands", async () => {
			const { container, refetch } = await open();

			// git's diff of a working tree that has changed on disk meanwhile.
			refetch("@@ -1,2 +1,2 @@\n a\n-B\n+C\n");

			await waitFor(() => {
				expect(
					container.querySelector(".text-file-editor-notice")?.textContent,
				).toBe(MISMATCH);
			});
		});
	});

	test("keeps an earlier save when a stage refreshes the change context", async () => {
		let disk = "a\nB\n";
		const saves: string[] = [];
		let stages = 0;
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				disk = JSON.parse(init.body as string).content;
				saves.push(disk);
				return new Response(JSON.stringify({ mtimeMs: saves.length + 1 }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			if (init?.method === "POST") {
				stages += 1;
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(disk, { headers: { "x-file-mtime-ms": "1" } });
		}) as unknown as typeof fetch;

		const props = {
			filePath: "notes.txt",
			repo: "test-repo",
			changeType: "modified" as const,
			onSaved: () => {},
			onStaged: () => {},
		};
		const { container, rerender } = render(
			<TextFileEditor
				{...props}
				comparisonContent={"a\nb\n"}
				changeDiff={"@@ -1,2 +1,2 @@\n a\n-b\n+B\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const view = await editorView(container);

		// Edit and save.
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "X\n" } });
		});
		fireEvent.click(await screen.findByRole("button", { name: "Save" }));
		await waitFor(() => {
			expect(saves.length).toBe(1);
		});
		// FilesPage refetches git's diff after a save.
		rerender(
			<TextFileEditor
				{...props}
				comparisonContent={"a\nb\n"}
				changeDiff={"@@ -1,2 +1,3 @@\n+X\n a\n-b\n+B\n"}
			/>,
		);

		// Stage the new first line, then hand the editor the change context that
		// FilesPage refetches after a stage.
		selectLines(view, 1);
		fireEvent.click(await enabledButton("Stage selection"));
		await waitFor(() => {
			expect(stages).toBe(1);
		});
		rerender(
			<TextFileEditor
				{...props}
				comparisonContent={"X\na\nb\n"}
				changeDiff={"@@ -1,3 +1,3 @@\n X\n a\n-b\n+B\n"}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-changedLine--added").length).toBe(
				1,
			);
		});

		// Edit and save again.
		const after = await editorView(container);
		act(() => {
			after.dispatch({
				changes: { from: after.state.doc.length, insert: "Y\n" },
			});
		});
		const save = screen.getByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});
		fireEvent.click(save);
		await waitFor(() => {
			expect(saves.length).toBe(2);
		});

		expect(saves[1]).toBe("X\na\nB\nY\n");
	});

	describe("the cursor's line", () => {
		const FILE = "a\nB\nc\nD\ne\n";
		// The second and fourth lines changed and unstaged.
		const BOTH_UNSTAGED = {
			comparison: "a\nb\nc\nd\ne\n",
			diff: "@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n-d\n+D\n e\n",
		};
		// The change to the second line staged.
		const ONE_STAGED = {
			comparison: "a\nB\nc\nd\ne\n",
			diff: "@@ -1,5 +1,5 @@\n a\n B\n c\n-d\n+D\n e\n",
		};
		// A strip, and one deleted line inside its 2px of padding each way.
		const STRIP_AND_DELETION = 48 + 24 + 4;

		// CodeMirror measures its layout in an animation frame, and the test
		// DOM lays nothing out, so a measure would make every line and widget
		// 0px tall from then on, and only those drawn afresh would take their
		// estimated heights. With no frames, every height is CodeMirror's
		// estimate.
		let requestAnimationFrame: typeof window.requestAnimationFrame;
		beforeEach(() => {
			requestAnimationFrame = window.requestAnimationFrame;
			window.requestAnimationFrame = () => 0;
		});
		afterEach(() => {
			window.requestAnimationFrame = requestAnimationFrame;
		});

		// Opens the file with the cursor on its fifth line, which the test lays
		// out at the given height on screen, in a scroller from 0 to 500px. A
		// context with text opens the staged view of a file, on that text.
		async function open(
			context: { comparison: string; diff: string | null; text?: string },
			cursorTop: number,
		) {
			globalThis.fetch = (async () =>
				new Response(FILE, {
					headers: { "x-file-mtime-ms": "1" },
				})) as unknown as typeof fetch;
			const props =
				context.text === undefined
					? {
							filePath: "notes.txt",
							repo: "test-repo",
							changeType: "modified" as const,
							onStaged: () => {},
						}
					: {
							filePath: "notes.txt",
							repo: "test-repo",
							changeType: "modified" as const,
							staged: true,
							onUnstaged: () => {},
						};
			const { container, rerender } = render(
				<TextFileEditor
					{...props}
					comparisonContent={context.comparison}
					changeDiff={context.diff}
					text={context.text}
				/>,
			);
			await waitFor(() => {
				expect(container.querySelector(".cm-content")).not.toBeNull();
			});
			const view = await editorView(container);
			const cursor = view.state.doc.line(5).from;
			act(() => {
				view.dispatch({ selection: { anchor: cursor } });
			});

			Object.defineProperty(view, "coordsAtPos", {
				value: () => ({
					left: 0,
					right: 10,
					top: cursorTop,
					bottom: cursorTop + 24,
				}),
			});
			view.scrollDOM.getBoundingClientRect = () =>
				({ top: 0, bottom: 500, left: 0, right: 400 }) as DOMRect;
			let scrollTop = 100;
			Object.defineProperty(view.scrollDOM, "scrollTop", {
				configurable: true,
				get: () => scrollTop,
				set: (value: number) => {
					scrollTop = value;
				},
			});

			// The scrolls the editor asks for from here on.
			const { EditorView } = await import("@codemirror/view");
			const scrollType = (
				EditorView.scrollIntoView(0) as unknown as { type: unknown }
			).type;
			const scrolls: { range: { head: number }; target: object }[] = [];
			const dispatch = view.dispatch.bind(view);
			view.dispatch = ((...specs: Parameters<typeof view.dispatch>) => {
				for (const spec of specs) {
					const effects = (spec as { effects?: unknown }).effects;
					for (const effect of [effects ?? []].flat()) {
						const { type, value } = effect as {
							type: unknown;
							value: { range: { head: number } };
						};
						if (type === scrollType) {
							scrolls.push({ range: value.range, target: value });
						}
					}
				}
				return dispatch(...specs);
			}) as typeof view.dispatch;

			// Scrolls as CodeMirror does once it has measured the redrawn
			// decorations, through the editor's scroll handlers.
			const { EditorSelection } = await import("@codemirror/state");
			const applyScroll = () => {
				const [{ range, target }] = scrolls;
				for (const handler of view.state.facet(EditorView.scrollHandler)) {
					if (
						handler(
							view,
							EditorSelection.cursor(range.head),
							target as Parameters<typeof handler>[2],
						)
					) {
						return;
					}
				}
				throw new Error("no handler took the scroll");
			};
			const handOver = (context: {
				comparison: string;
				diff: string;
				text?: string;
			}) => {
				rerender(
					<TextFileEditor
						{...props}
						comparisonContent={context.comparison}
						changeDiff={context.diff}
						text={context.text}
					/>,
				);
			};
			return {
				container,
				view,
				cursor,
				scrolls,
				applyScroll,
				handOver,
				scrollTop: () => scrollTop,
			};
		}

		test("stays put when a strip appears above it", async () => {
			const editor = await open(ONE_STAGED, 300);

			// Unstaging the second line gives it a strip and its deleted line.
			editor.handOver(BOTH_UNSTAGED);

			expect(editor.scrolls.map(({ range }) => range.head)).toEqual([
				editor.cursor,
			]);
			editor.applyScroll();
			expect(editor.scrollTop()).toBe(100 + STRIP_AND_DELETION);
		});

		test("stays put when a strip above it goes", async () => {
			const editor = await open(BOTH_UNSTAGED, 300);

			editor.handOver(ONE_STAGED);

			editor.applyScroll();
			expect(editor.scrollTop()).toBe(100 - STRIP_AND_DELETION);
		});

		test("stays put when the staged text loses a line above it, with its strip", async () => {
			// The index adds a second line, staged, and the cursor is on "d".
			const HEAD = "a\nb\nc\nd\ne\n";
			const editor = await open(
				{
					text: "a\nX\nb\nc\nd\ne\n",
					comparison: HEAD,
					diff: "@@ -1,5 +1,6 @@\n a\n+X\n b\n c\n d\n e\n",
				},
				300,
			);

			// Unstaging the added line takes it out of the index's text.
			act(() => {
				editor.handOver({ text: HEAD, comparison: HEAD, diff: "" });
			});

			// The scroll names the cursor's line in the text as it is now, and
			// moves the view by the line and the strip that went above it.
			expect(editor.view.state.doc.toString()).toBe(HEAD);
			expect(editor.scrolls.map(({ range }) => range.head)).toEqual([
				editor.view.state.doc.line(4).from,
			]);
			editor.applyScroll();
			expect(editor.scrollTop()).toBe(100 - 48 - editor.view.defaultLineHeight);
		});

		test("is left to CodeMirror when it is off screen", async () => {
			const editor = await open(ONE_STAGED, 520);

			editor.handOver(BOTH_UNSTAGED);

			expect(editor.scrolls).toEqual([]);
		});

		test("is left to CodeMirror as the file opens", async () => {
			const editor = await open(
				{ comparison: BOTH_UNSTAGED.comparison, diff: null },
				300,
			);

			// git's diff places the first strips.
			editor.handOver(BOTH_UNSTAGED);

			expect(editor.scrolls).toEqual([]);
		});

		test("keeps the deleted lines drawn when the refreshed diff leaves them as they were", async () => {
			const editor = await open(BOTH_UNSTAGED, 300);
			const chunks = [...editor.container.querySelectorAll(".cm-deletedChunk")];
			expect(chunks.length).toBe(2);

			// The same changes, in git's diff with its headers.
			editor.handOver({
				comparison: BOTH_UNSTAGED.comparison,
				diff: `diff --git a/notes.txt b/notes.txt\nindex ${B_MODIFIED_BLOBS} 100644\n--- a/notes.txt\n+++ b/notes.txt\n${BOTH_UNSTAGED.diff}`,
			});

			const after = [...editor.container.querySelectorAll(".cm-deletedChunk")];
			expect(after.length).toBe(2);
			expect(after[0] === chunks[0] && after[1] === chunks[1]).toBe(true);
		});
	});
});

describe("emptied files", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	test("opens a tracked file whose every line was deleted", async () => {
		globalThis.fetch = (async () =>
			new Response("", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				changeType="modified"
				changeDiff={
					"--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +0,0 @@\n-a\n-b\n"
				}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelector(".cm-deletedChunk")).not.toBeNull();
		});
		expect(container.querySelector(".text-file-editor-error")).toBeNull();
	});
});

describe("deleted files", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderDeleted(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		const contentUrls: string[] = [];
		globalThis.fetch = (async (input: string) => {
			contentUrls.push(input);
			return new Response("gone line 1\ngone line 2\n", {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				changeType="deleted"
				deleted
				{...props}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		return { container, contentUrls };
	}

	test("loads the index blob for an unstaged deletion and strikes every line", async () => {
		const { container, contentUrls } = await renderDeleted();

		expect(
			contentUrls.some(
				(url) =>
					url.includes("/api/git/base-content") && url.includes("staged=false"),
			),
		).toBe(true);
		await waitFor(() => {
			expect(
				container.querySelector(".cm-changedLine--deleted"),
			).not.toBeNull();
		});
		expect(barStatus(container)).toBe("Deleted file");
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
		// Nothing stages by line: the bar's Stage stays greyed out.
		expect(
			screen
				.getAllByRole("button", { name: /^(Stage|Unstage)/ })
				.map((button) => [button.textContent, greyed(button)]),
		).toEqual([["Stage", true]]);
	});

	test("loads the HEAD blob for a staged deletion", async () => {
		const { contentUrls } = await renderDeleted({ staged: true });

		expect(
			contentUrls.some(
				(url) =>
					url.includes("/api/git/base-content") && url.includes("staged=true"),
			),
		).toBe(true);
	});

	test("stages or unstages the deletion from the menu, with Stage or Unstage greyed out in the bar", async () => {
		for (const [staged, label, main, busy] of [
			[false, "Stage deletion", "Stage", "Staging..."],
			[true, "Unstage deletion", "Unstage", "Unstaging..."],
		] as const) {
			let clicks = 0;
			const fileAction = {
				label,
				onClick: () => {
					clicks += 1;
				},
			};
			const { container } = await renderDeleted({ staged, fileAction });

			expect(barButtons(container)).toEqual([
				"notes.txt",
				main,
				"Previous change",
				"Next change",
				"More actions",
			]);
			expect(greyed(screen.getByRole("button", { name: main }))).toBe(true);
			fireEvent.click(await enabledMenuItem(label));
			expect(clicks).toBe(1);
			cleanup();

			// While it is under way, the main action's place says so.
			await renderDeleted({
				staged,
				fileAction: { ...fileAction, disabled: true, pending: true },
			});
			expect(greyed(screen.getByRole("button", { name: busy }))).toBe(true);
			cleanup();
		}
	});
});

describe("line wrapping", () => {
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		globalThis.localStorage.clear();
		globalThis.fetch = (async () =>
			new Response("alpha\nbeta\n", {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderEditor() {
		const { container } = render(
			<TextFileEditor filePath="notes.md" repo="test-repo" />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		return container;
	}

	function isWrapping(container: HTMLElement) {
		return container
			.querySelector(".cm-content")
			?.classList.contains("cm-lineWrapping");
	}

	test("wraps by default", async () => {
		const container = await renderEditor();

		expect(isWrapping(container)).toBe(true);
	});

	test("every open editor follows the choice", async () => {
		// Both sides of a file are open at once, one of them out of sight.
		const { container } = render(
			<>
				<div data-testid="first">
					<TextFileEditor filePath="notes.md" repo="test-repo" />
				</div>
				<div data-testid="second">
					<TextFileEditor filePath="notes.md" repo="test-repo" staged />
				</div>
			</>,
		);
		await waitFor(() => {
			expect(container.querySelectorAll(".cm-content").length).toBe(2);
		});
		const first = screen.getByTestId("first");
		const second = screen.getByTestId("second");

		fireEvent.click(
			within(first).getByRole("button", { name: "More actions" }),
		);
		fireEvent.click(
			within(first).getByRole("menuitemcheckbox", { name: "Wrap lines" }),
		);

		await waitFor(() => {
			expect(isWrapping(first)).toBe(false);
			expect(isWrapping(second)).toBe(false);
		});
	});

	test("toggling off reconfigures the editor and stores the choice", async () => {
		const container = await renderEditor();
		const more = screen.getByRole("button", { name: "More actions" });

		fireEvent.click(more);
		const wrap = screen.getByRole("menuitemcheckbox", { name: "Wrap lines" });
		expect(wrap.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(wrap);

		await waitFor(() => {
			expect(isWrapping(container)).toBe(false);
		});
		expect(globalThis.localStorage.getItem("rift:editor-line-wrap")).toBe(
			"false",
		);
		// Choosing an item closes the menu, which shows the new state when it
		// opens again.
		expect(screen.queryByRole("menu") === null).toBe(true);
		fireEvent.click(more);
		expect(
			screen
				.getByRole("menuitemcheckbox", { name: "Wrap lines" })
				.getAttribute("aria-checked"),
		).toBe("false");
	});

	test("restores a stored preference of off", async () => {
		globalThis.localStorage.setItem("rift:editor-line-wrap", "false");

		const container = await renderEditor();

		expect(isWrapping(container)).toBe(false);
	});
});

describe("Enter", () => {
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		globalThis.localStorage.clear();
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderEditor(
		filePath: string,
		content: string,
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		globalThis.fetch = (async () =>
			new Response(content, {
				headers: { "x-file-mtime-ms": "1" },
			})) as unknown as typeof fetch;
		const { container } = render(
			<TextFileEditor filePath={filePath} repo="test-repo" {...props} />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	// Chrome on Android's EditContext inserts nothing for Enter, so the key
	// itself, which CodeMirror's view passes on, is all the editor gets.
	function pressEnter(view: View, at: number) {
		act(() => {
			view.dispatch({ selection: { anchor: at } });
		});
		act(() => {
			fireEvent.keyDown(view.contentDOM, { key: "Enter", keyCode: 13 });
		});
	}

	test("breaks a line of plain text", async () => {
		const view = await renderEditor("notes.txt", "alpha\nbeta\n");

		pressEnter(view, "alp".length);

		expect(view.state.doc.toString()).toBe("alp\nha\nbeta\n");
		expect(view.state.selection.main.head).toBe("alp\n".length);
	});

	test("breaks a line of Markdown prose, and continues a list", async () => {
		const { language } = await import("@codemirror/language");
		const view = await renderEditor("notes.md", "Some prose.\n\n* one\n");
		await waitFor(() => {
			expect(view.state.facet(language) !== null).toBe(true);
		});

		pressEnter(view, "Some prose.".length);
		expect(view.state.doc.toString()).toBe("Some prose.\n\n\n* one\n");

		pressEnter(view, "Some prose.\n\n\n* one".length);
		expect(view.state.doc.toString()).toBe("Some prose.\n\n\n* one\n* \n");
	});

	// Markdown's binding continues a list only from after a line's marker.
	test("breaks a Markdown list line before its marker", async () => {
		const { language } = await import("@codemirror/language");
		const view = await renderEditor("notes.md", "* one\n    - detail\n* two\n");
		await waitFor(() => {
			expect(view.state.facet(language) !== null).toBe(true);
		});

		pressEnter(view, "* one\n    - detail\n".length);

		expect(view.state.doc.toString()).toBe("* one\n    - detail\n\n* two\n");
	});

	async function renderMarkdown(
		content: string,
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		const { language } = await import("@codemirror/language");
		const view = await renderEditor("notes.md", content, props);
		await waitFor(() => {
			expect(view.state.facet(language) !== null).toBe(true);
		});
		return view;
	}

	// Each list marker and a quote's mark, with the line Enter continues it on.
	const MARKUP = [
		["*", "*"],
		["-", "-"],
		["+", "+"],
		["1.", "2."],
		[">", ">"],
	];

	for (const [marker, next] of MARKUP) {
		test(`leaves an empty "${marker} " above the text when Enter splits a line just after it`, async () => {
			const view = await renderMarkdown(`${marker} text\n`);

			pressEnter(view, `${marker} `.length);

			expect(view.state.doc.toString()).toBe(`${marker} \n${next} text\n`);
			expect(view.state.selection.main.head).toBe(
				`${marker} \n${next} `.length,
			);
		});

		test(`continues a "${marker} " line split mid-text, leaving no trailing space`, async () => {
			const view = await renderMarkdown(`${marker} one two\n`);

			pressEnter(view, `${marker} one `.length);

			expect(view.state.doc.toString()).toBe(`${marker} one\n${next} two\n`);
			expect(view.state.selection.main.head).toBe(
				`${marker} one\n${next} `.length,
			);
		});

		test(`leaves Backspace just after "${marker} " to the browser`, async () => {
			const view = await renderMarkdown(`${marker} text\n`);
			act(() => {
				view.dispatch({ selection: { anchor: `${marker} `.length } });
			});

			// No binding takes the key, so the browser deletes one character.
			let unhandled = false;
			act(() => {
				unhandled = fireEvent.keyDown(view.contentDOM, {
					key: "Backspace",
					keyCode: 8,
				});
			});

			expect(unhandled).toBe(true);
			expect(view.state.doc.toString()).toBe(`${marker} text\n`);
		});
	}

	test("keeps the space after a nested list's marker", async () => {
		const view = await renderMarkdown("* one\n  - two\n");

		pressEnter(view, "* one\n  - ".length);

		expect(view.state.doc.toString()).toBe("* one\n  - \n  - two\n");
	});

	test("renumbers the items below a numbered item split just after its marker", async () => {
		const view = await renderMarkdown("1. one\n2. two\n");

		pressEnter(view, "1. ".length);

		expect(view.state.doc.toString()).toBe("1. \n2. one\n3. two\n");
	});

	for (const [first, second, third] of [
		["*", "*", "*"],
		["-", "-", "-"],
		["+", "+", "+"],
		["1.", "2.", "3."],
	]) {
		test(`ends a "${first}" list on Enter in its last, empty item`, async () => {
			const list = `${first} one\n${second} two\n`;
			const view = await renderMarkdown(`${list}${third} \n`);

			pressEnter(view, `${list}${third} `.length);

			expect(view.state.doc.toString()).toBe(`${list}\n`);
			expect(view.state.selection.main.head).toBe(list.length);
		});
	}

	test("keeps the space after a task item's box", async () => {
		const view = await renderMarkdown("- [ ] text\n");

		pressEnter(view, "- [ ] ".length);

		expect(view.state.doc.toString()).toBe("- [ ] \n- [ ] text\n");
		expect(view.state.selection.main.head).toBe("- [ ] \n- [ ] ".length);
	});

	test("keeps every space after a marker followed by several", async () => {
		const view = await renderMarkdown("*   text\n");

		pressEnter(view, "*   ".length);

		expect(view.state.doc.toString()).toBe("*   \n*   text\n");
		expect(view.state.selection.main.head).toBe("*   \n*   ".length);
	});

	// Typing a list's first item and pressing Enter twice leaves the list.
	for (const [first, second] of [
		["*", "*"],
		["1.", "2."],
	]) {
		test(`ends a "${first}" list on Enter in its empty second item`, async () => {
			const view = await renderMarkdown(`${first} one\n`);

			pressEnter(view, `${first} one`.length);
			expect(view.state.doc.toString()).toBe(`${first} one\n${second} \n`);
			pressEnter(view, `${first} one\n${second} `.length);

			expect(view.state.doc.toString()).toBe(`${first} one\n\n`);
			expect(view.state.selection.main.head).toBe(`${first} one\n`.length);
		});
	}

	test("leaves a read-only view's Markdown alone", async () => {
		const view = await renderMarkdown("* text\n", { staged: true });

		pressEnter(view, "* ".length);

		expect(view.state.doc.toString()).toBe("* text\n");
	});

	test("ends a quote on Enter in a second empty quoted line", async () => {
		const view = await renderMarkdown("> one\n> \n");

		pressEnter(view, "> one\n> ".length);
		expect(view.state.doc.toString()).toBe("> one\n> \n> \n");

		pressEnter(view, "> one\n> \n> ".length);
		expect(view.state.doc.toString()).toBe("> one\n\n\n");
	});
});

describe("menu", () => {
	const originalFetch = globalThis.fetch;
	let contentUrls: string[] = [];

	beforeEach(() => {
		contentUrls = [];
		globalThis.fetch = (async (input: string) => {
			contentUrls.push(input);
			return new Response("alpha\nbeta\n", {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function renderEditor(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		const { container } = render(
			<TextFileEditor filePath="notes.md" repo="test-repo" {...props} />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		return container;
	}

	function menuItems() {
		return [...screen.getByRole("menu").querySelectorAll("button")].map(
			(item) => [item.getAttribute("role"), item.textContent],
		);
	}

	test("opens upward from More actions at the end of the bar, and closes again", async () => {
		const container = await renderEditor();
		const more = screen.getByRole("button", { name: "More actions" });
		expect(more.getAttribute("aria-expanded")).toBe("false");
		expect(screen.queryByRole("menu") === null).toBe(true);

		fireEvent.click(more);

		expect(more.getAttribute("aria-expanded")).toBe("true");
		expect(
			container
				.querySelector(".text-file-editor-bar")
				?.lastElementChild?.contains(screen.getByRole("menu")),
		).toBe(true);
		expect(menuItems()).toEqual([
			["menuitem", "Undo"],
			["menuitem", "Redo"],
			["menuitemcheckbox", "Wrap lines"],
			["menuitem", "Reload"],
		]);

		fireEvent.click(more);
		expect(screen.queryByRole("menu") === null).toBe(true);
	});

	test("offers Clear picks where lines can be picked", async () => {
		await renderEditor({
			comparisonContent: "alpha\n",
			changeDiff: "@@ -1 +1,2 @@\n alpha\n+beta\n",
			changeType: "modified",
			onStaged: () => {},
		});
		fireEvent.click(screen.getByRole("button", { name: "More actions" }));

		expect(menuItems()).toEqual([
			["menuitem", "Undo"],
			["menuitem", "Redo"],
			["menuitemcheckbox", "Wrap lines"],
			["menuitem", "Reload"],
			["menuitem", "Clear picks"],
		]);
	});

	test("offers the action on the whole file last", async () => {
		const added = {
			comparisonContent: "",
			changeDiff: "@@ -0,0 +1,2 @@\n+alpha\n+beta\n",
			onStaged: () => {},
		};
		for (const props of [
			// The page's action.
			{
				...added,
				changeType: "modified" as const,
				fileAction: { label: "Stage file", onClick: () => {} },
			},
			// The editor's own, for an untracked file.
			{ ...added, changeType: "untracked" as const },
		]) {
			await renderEditor(props);
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));

			expect(menuItems()).toEqual([
				["menuitem", "Undo"],
				["menuitem", "Redo"],
				["menuitemcheckbox", "Wrap lines"],
				["menuitem", "Reload"],
				["menuitem", "Clear picks"],
				["menuitem", "Stage file"],
			]);
			cleanup();
		}
	});

	test("Reload rereads the file and closes the menu", async () => {
		let reloads = 0;
		await renderEditor({
			onReload: () => {
				reloads += 1;
			},
		});
		expect(contentUrls.length).toBe(1);

		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));

		await waitFor(() => {
			expect(contentUrls.length).toBe(2);
		});
		expect(contentUrls[1]).toContain("_reload=1");
		expect(reloads).toBe(1);
		expect(screen.queryByRole("menu") === null).toBe(true);
	});

	test("closes on a tap outside it, but not on one inside it", async () => {
		const container = await renderEditor();
		const more = screen.getByRole("button", { name: "More actions" });
		fireEvent.click(more);

		fireEvent.pointerDown(screen.getByRole("menu"));
		fireEvent.pointerDown(more);
		expect(screen.queryByRole("menu") === null).toBe(false);

		fireEvent.pointerDown(container.querySelector(".cm-content") as Element);
		expect(screen.queryByRole("menu") === null).toBe(true);
		expect(more.getAttribute("aria-expanded")).toBe("false");
	});
});

describe("Undo and Redo", () => {
	const originalFetch = globalThis.fetch;
	const originalConfirm = window.confirm;
	// What the file holds on disk, which a load reads.
	let onDisk = "";
	let saved: string[] = [];
	let staged: unknown[] = [];

	beforeEach(() => {
		onDisk = "alpha\nbeta\n";
		saved = [];
		staged = [];
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				const { content } = JSON.parse(init.body as string);
				saved.push(content);
				onDisk = content;
				return new Response(JSON.stringify({ mtimeMs: 2 }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			if (init?.method === "POST") {
				staged.push(JSON.parse(init.body as string));
				return new Response(JSON.stringify({ files: [] }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(onDisk, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
		window.confirm = originalConfirm;
	});

	async function renderEditor(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		const result = render(
			<TextFileEditor filePath="notes.txt" repo="test-repo" {...props} />,
		);
		await waitFor(() => {
			expect(result.container.querySelector(".cm-content")).not.toBeNull();
		});
		return { ...result, view: await currentView(result.container) };
	}

	// The editor's view, which a load builds afresh.
	async function currentView(container: HTMLElement) {
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		return view;
	}

	function type(view: View, text: string, at = 0) {
		act(() => {
			view.dispatch({
				changes: { from: at, insert: text },
				userEvent: "input.type",
			});
		});
	}

	// The named item of the menu, opening it if it is closed.
	function menuItem(name: "Undo" | "Redo") {
		if (screen.queryByRole("menu") === null) {
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		}
		return screen.getByRole("menuitem", { name }) as HTMLButtonElement;
	}

	function pressKey(view: View, key: string, shiftKey = false) {
		act(() => {
			fireEvent.keyDown(view.contentDOM, {
				key: shiftKey ? key.toUpperCase() : key,
				keyCode: key.toUpperCase().charCodeAt(0),
				ctrlKey: true,
				shiftKey,
			});
		});
	}

	test("undoes and redoes from the menu, each greyed out while there is nothing to do", async () => {
		const { view } = await renderEditor();
		expect(greyed(menuItem("Undo"))).toBe(true);
		expect(greyed(menuItem("Redo"))).toBe(true);
		// A tap on a greyed-out item does nothing, and the menu stays open.
		fireEvent.click(menuItem("Redo"));
		expect(screen.queryByRole("menu") === null).toBe(false);

		// The menu follows the history as it changes, while it is open.
		type(view, "new ");
		expect(greyed(menuItem("Undo"))).toBe(false);
		expect(greyed(menuItem("Redo"))).toBe(true);

		fireEvent.click(menuItem("Undo"));
		expect(view.state.doc.toString()).toBe("alpha\nbeta\n");
		expect(screen.queryByRole("menu") === null).toBe(true);
		expect(greyed(menuItem("Undo"))).toBe(true);
		expect(greyed(menuItem("Redo"))).toBe(false);

		fireEvent.click(menuItem("Redo"));
		expect(view.state.doc.toString()).toBe("new alpha\nbeta\n");
		expect(greyed(menuItem("Undo"))).toBe(false);
		expect(greyed(menuItem("Redo"))).toBe(true);
	});

	// historyKeymap binds Ctrl+Shift+Z itself on Linux, but the editor's own
	// binding runs ahead of it, so this exercises that one everywhere.
	test("undoes with Ctrl+Z, and redoes with Ctrl+Shift+Z or Ctrl+Y", async () => {
		const { view } = await renderEditor();
		type(view, "new ");

		pressKey(view, "z");
		expect(view.state.doc.toString()).toBe("alpha\nbeta\n");
		pressKey(view, "z", true);
		expect(view.state.doc.toString()).toBe("new alpha\nbeta\n");
		pressKey(view, "z");
		expect(view.state.doc.toString()).toBe("alpha\nbeta\n");
		pressKey(view, "y");
		expect(view.state.doc.toString()).toBe("new alpha\nbeta\n");
	});

	test("keeps the history across a save, so Undo can go back past it", async () => {
		const { container, view } = await renderEditor();
		type(view, "new ");
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});
		expect(saved).toEqual(["new alpha\nbeta\n"]);

		fireEvent.click(menuItem("Undo"));

		expect(view.state.doc.toString()).toBe("alpha\nbeta\n");
		expect(barStatus(container)).toBe("Unsaved changes");
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(saved).toEqual(["new alpha\nbeta\n", "alpha\nbeta\n"]);
		});
	});

	test("counts Redo back to the saved text as no unsaved changes", async () => {
		const { container, view } = await renderEditor();
		type(view, "new ");
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});

		fireEvent.click(menuItem("Undo"));
		expect(barStatus(container)).toBe("Unsaved changes");
		fireEvent.click(menuItem("Redo"));

		expect(view.state.doc.toString()).toBe("new alpha\nbeta\n");
		expect(barStatus(container)).toBe("");
		expect(greyed(screen.getByRole("button", { name: "Save" }))).toBe(true);
	});

	test("starts the history at a restored draft, so Undo cannot drop it", async () => {
		writeDraft("test-repo", "notes.txt", {
			text: "draft\n",
			baseHash: hashText(onDisk),
		});
		const { container, view } = await renderEditor();

		fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

		expect(view.state.doc.toString()).toBe("draft\n");
		expect(greyed(menuItem("Undo"))).toBe(true);
		pressKey(view, "z");
		expect(view.state.doc.toString()).toBe("draft\n");
		expect(barStatus(container)).toBe("Unsaved changes");
		expect(readDraft("test-repo", "notes.txt")?.text).toBe("draft\n");
	});

	test("keeps the history across staging lines", async () => {
		const props = {
			comparisonContent: "alpha\nbeta\n",
			changeType: "modified" as const,
			onStaged: () => {},
		};
		const { container, rerender, view } = await renderEditor({
			...props,
			changeDiff: "",
		});
		type(view, "new\n");
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});
		// The page hands the editor git's diff of the file as saved.
		rerender(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				{...props}
				changeDiff={"@@ -1,2 +1,3 @@\n+new\n alpha\n beta\n"}
			/>,
		);
		selectLines(view, 1);
		fireEvent.click(await enabledButton("Stage selection"));
		await waitFor(() => {
			expect(staged.length).toBe(1);
		});

		fireEvent.click(menuItem("Undo"));

		expect(view.state.doc.toString()).toBe("alpha\nbeta\n");
	});

	test("drops the history on Reload, so Undo cannot bring back what the file held before", async () => {
		const { container, view } = await renderEditor();
		type(view, "mine ");
		expect(greyed(menuItem("Undo"))).toBe(false);
		window.confirm = () => true;
		onDisk = "theirs\n";

		fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }));

		const { EditorView } = await import("@codemirror/view");
		await waitFor(() => {
			const editor = container.querySelector<HTMLElement>(".cm-editor");
			expect(
				editor && EditorView.findFromDOM(editor)?.state.doc.toString(),
			).toBe("theirs\n");
		});
		const reloaded = await currentView(container);
		expect(greyed(menuItem("Undo"))).toBe(true);
		expect(greyed(menuItem("Redo"))).toBe(true);
		pressKey(reloaded, "z");
		expect(reloaded.state.doc.toString()).toBe("theirs\n");
	});

	for (const props of [{ staged: true }, { readOnly: true }]) {
		test(`greys out Undo and Redo in a read-only view (${Object.keys(props)[0]})`, async () => {
			const { view } = await renderEditor(props);

			// As the staged view's text is brought up to date after an unstage.
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "new " } });
			});

			expect(greyed(menuItem("Undo"))).toBe(true);
			expect(greyed(menuItem("Redo"))).toBe(true);
			pressKey(view, "z");
			expect(view.state.doc.toString()).toBe("new alpha\nbeta\n");
		});
	}
});

describe("saving", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
	});

	async function editAndSave(fileContent: string) {
		const requests: RequestInit[] = [];
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				requests.push(init);
				return new Response(JSON.stringify({ mtimeMs: 2 }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(fileContent, {
				headers: { "x-file-mtime-ms": "1" },
			});
		}) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor filePath="notes.md" repo="test-repo" />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});

		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "new line\n" } });
		});

		const save = await screen.findByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});
		fireEvent.click(save);

		await waitFor(() => {
			expect(requests.length).toBe(1);
		});
		return JSON.parse(requests[0].body as string).content as string;
	}

	test("keeps a CRLF file in CRLF", async () => {
		expect(await editAndSave("alpha\r\nbeta\r\n")).toBe(
			"new line\r\nalpha\r\nbeta\r\n",
		);
	});

	describe("the file's changes in the answer", () => {
		const CHANGES = [{ path: "notes.md", status: "modified", staged: false }];
		const CONTEXT = {
			unstagedDiff: {
				diff: "@@ -1 +1,2 @@\n+new line\n alpha\n",
				truncated: false,
			},
		};

		// Edits and saves the file, its save answered with `answer`, and
		// returns the save's body and what the page was called back with.
		async function saveWith(answer: object, onPage = true) {
			const bodies: unknown[] = [];
			const calls: unknown[][] = [];
			globalThis.fetch = (async (_input: string, init?: RequestInit) => {
				if (init?.method === "PUT") {
					bodies.push(JSON.parse(init.body as string));
					return new Response(JSON.stringify(answer), {
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("alpha\n", {
					headers: { "x-file-mtime-ms": "1" },
				});
			}) as unknown as typeof fetch;
			const { container } = render(
				<TextFileEditor
					filePath="notes.md"
					repo="test-repo"
					onSaved={onPage ? (...args) => calls.push(args) : undefined}
				/>,
			);
			await waitFor(() => {
				expect(container.querySelector(".cm-content")).not.toBeNull();
			});
			const { EditorView } = await import("@codemirror/view");
			const view = EditorView.findFromDOM(
				container.querySelector(".cm-editor") as HTMLElement,
			);
			act(() => {
				view?.dispatch({ changes: { from: 0, insert: "new line\n" } });
			});
			fireEvent.click(await enabledButton("Save"));
			await waitFor(() => {
				expect(bodies.length).toBe(1);
				expect(barStatus(container)).toBe("");
			});
			return { body: bodies[0], calls };
		}

		test("asks for them when the page draws from them, and hands them over", async () => {
			const { body, calls } = await saveWith({
				mtimeMs: 2,
				files: CHANGES,
				context: CONTEXT,
			});

			expect(body).toEqual({
				content: "new line\nalpha\n",
				expectedMtimeMs: 1,
				context: {},
			});
			expect(calls).toEqual([[CHANGES, CONTEXT]]);
		});

		test("tells the page to read them afresh when the answer leaves them out", async () => {
			const { calls } = await saveWith({ mtimeMs: 2 });

			expect(calls).toEqual([[]]);
		});

		test("asks for nothing more than the save without a page to draw them", async () => {
			const { body } = await saveWith({ mtimeMs: 2 }, false);

			expect(body).toEqual({
				content: "new line\nalpha\n",
				expectedMtimeMs: 1,
			});
		});
	});

	describe("drafts", () => {
		const REPO = "test-repo";
		const PATH = "notes.md";
		// Drafts are written once typing pauses for half a second.
		const PAUSE_MS = 650;

		beforeEach(() => {
			globalThis.localStorage.clear();
		});

		function saved() {
			return new Response(JSON.stringify({ mtimeMs: 2 }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		async function renderEditable(
			onDisk: string,
			save: () => Promise<Response> = async () => saved(),
		) {
			globalThis.fetch = (async (_input: string, init?: RequestInit) => {
				if (init?.method === "PUT") {
					return save();
				}
				return new Response(onDisk, { headers: { "x-file-mtime-ms": "1" } });
			}) as unknown as typeof fetch;

			const rendered = render(<TextFileEditor filePath={PATH} repo={REPO} />);
			await waitFor(() => {
				expect(rendered.container.querySelector(".cm-content")).not.toBeNull();
			});
			const { EditorView } = await import("@codemirror/view");
			const view = EditorView.findFromDOM(
				rendered.container.querySelector(".cm-editor") as HTMLElement,
			);
			if (!view) throw new Error("editor view not found");
			return { ...rendered, view };
		}

		function pause(ms: number) {
			return new Promise((resolve) => setTimeout(resolve, ms));
		}

		test("keeps unsaved edits as a draft once typing pauses, until they are saved", async () => {
			const { view } = await renderEditable("alpha\n");

			act(() => {
				view.dispatch({ changes: { from: 0, insert: "x" } });
			});
			expect(readDraft(REPO, PATH)).toBeNull();
			await pause(PAUSE_MS);
			expect(readDraft(REPO, PATH)).toEqual({
				text: "xalpha\n",
				baseHash: hashText("alpha\n"),
			});

			const save = screen.getByRole("button", { name: "Save" });
			await waitFor(() => {
				expect(greyed(save)).toBe(false);
			});
			fireEvent.click(save);
			await waitFor(() => {
				expect(readDraft(REPO, PATH)).toBeNull();
			});
		});

		test("keeps edits made while a save is in flight unsaved, as a draft of the saved text", async () => {
			let finishSave = () => {};
			const { view } = await renderEditable(
				"alpha\n",
				() =>
					new Promise<Response>((resolve) => {
						finishSave = () => resolve(saved());
					}),
			);

			act(() => {
				view.dispatch({ changes: { from: 0, insert: "x" } });
			});
			const save = screen.getByRole("button", { name: "Save" });
			await waitFor(() => {
				expect(greyed(save)).toBe(false);
			});
			fireEvent.click(save);
			await screen.findByRole("button", { name: "Saving..." });
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "y" } });
			});
			await act(async () => {
				finishSave();
			});

			await screen.findByRole("button", { name: "Save" });
			expect(view.state.doc.toString()).toBe("yxalpha\n");
			expect(screen.getByText("Unsaved changes")).toBeDefined();
			await pause(PAUSE_MS);
			expect(readDraft(REPO, PATH)).toEqual({
				text: "yxalpha\n",
				baseHash: hashText("xalpha\n"),
			});
		});

		describe("a save answered after the buffer is loaded afresh", () => {
			const OTHER = "other.md";

			// Serves each file with its own mtime, holding every save until the
			// test lets it finish.
			function mockFiles(
				files: Record<string, { text: string; mtime: number }>,
			) {
				const saves: { path: string; expectedMtimeMs: number }[] = [];
				let finishSave = () => {};
				globalThis.fetch = (async (input: string, init?: RequestInit) => {
					const path = new URL(input, "http://rift.test").searchParams.get(
						"path",
					) as string;
					if (init?.method === "PUT") {
						const { expectedMtimeMs } = JSON.parse(init.body as string);
						saves.push({ path, expectedMtimeMs });
						return new Promise<Response>((resolve) => {
							finishSave = () => resolve(saved());
						});
					}
					return new Response(files[path].text, {
						headers: { "x-file-mtime-ms": String(files[path].mtime) },
					});
				}) as unknown as typeof fetch;
				return { saves, finishSave: () => finishSave() };
			}

			async function currentView(container: HTMLElement) {
				const { EditorView } = await import("@codemirror/view");
				return await waitFor(() => {
					const editor = container.querySelector<HTMLElement>(".cm-editor");
					const view = editor ? EditorView.findFromDOM(editor) : null;
					if (!view) throw new Error("editor view not found");
					return view;
				});
			}

			async function editAndStartSave(container: HTMLElement) {
				const view = await currentView(container);
				act(() => {
					view.dispatch({ changes: { from: 0, insert: "x" } });
				});
				const save = screen.getByRole("button", { name: "Save" });
				await waitFor(() => {
					expect(greyed(save)).toBe(false);
				});
				fireEvent.click(save);
				await screen.findByRole("button", { name: "Saving..." });
			}

			async function opened(container: HTMLElement, text: string) {
				await waitFor(async () => {
					expect((await currentView(container)).state.doc.toString()).toBe(
						text,
					);
				});
			}

			test("leaves another file opened meanwhile alone", async () => {
				const server = mockFiles({
					[PATH]: { text: "alpha\n", mtime: 1 },
					[OTHER]: { text: "bravo\n", mtime: 7 },
				});
				const { container, rerender } = render(
					<TextFileEditor filePath={PATH} repo={REPO} />,
				);
				await editAndStartSave(container);

				rerender(<TextFileEditor filePath={OTHER} repo={REPO} />);
				await opened(container, "bravo\n");
				await act(async () => {
					server.finishSave();
				});
				await pause(PAUSE_MS);

				expect(barStatus(container)).toBe("");
				expect(readDraft(REPO, OTHER)).toBeNull();
				// The saved file's draft, kept as it was left, held just what was
				// saved.
				expect(readDraft(REPO, PATH)).toBeNull();

				// The other file saves against its own mtime.
				await editAndStartSave(container);
				expect(server.saves.at(-1)).toEqual({
					path: OTHER,
					expectedMtimeMs: 7,
				});
			});

			test("keeps no draft of the text from before the save when the file loads again", async () => {
				// The server has not written the save when the file loads again, so
				// the buffer holds the text from before it.
				const server = mockFiles({
					[PATH]: { text: "alpha\n", mtime: 1 },
					[OTHER]: { text: "bravo\n", mtime: 7 },
				});
				const { container, rerender } = render(
					<TextFileEditor filePath={PATH} repo={REPO} />,
				);
				await editAndStartSave(container);
				rerender(<TextFileEditor filePath={OTHER} repo={REPO} />);
				await opened(container, "bravo\n");
				rerender(<TextFileEditor filePath={PATH} repo={REPO} />);
				await opened(container, "alpha\n");

				await act(async () => {
					server.finishSave();
				});
				await pause(PAUSE_MS);

				expect(barStatus(container)).toBe("");
				expect(readDraft(REPO, PATH)?.text).not.toBe("alpha\n");
			});
		});

		describe("a save answered after its editor closed", () => {
			// Holds each save's response until the test releases it, as a stalled
			// connection would. The save reaches the disk as it arrives, or, when
			// the request itself stalled, only with the response.
			function slowServer(initial: string, { writesOnArrival = true } = {}) {
				let disk = initial;
				let mtime = 1;
				let release = () => {};
				globalThis.fetch = (async (_input: string, init?: RequestInit) => {
					if (init?.method === "PUT") {
						const { content } = JSON.parse(init.body as string);
						const write = () => {
							disk = content;
							mtime += 1;
							return mtime;
						};
						const written = writesOnArrival ? write() : null;
						return new Promise<Response>((resolve) => {
							release = () =>
								resolve(
									new Response(
										JSON.stringify({ mtimeMs: written ?? write() }),
										{ headers: { "Content-Type": "application/json" } },
									),
								);
						});
					}
					return new Response(disk, {
						headers: { "x-file-mtime-ms": String(mtime) },
					});
				}) as unknown as typeof fetch;
				return { release: () => release() };
			}

			async function openEditor() {
				const rendered = render(<TextFileEditor filePath={PATH} repo={REPO} />);
				const { EditorView } = await import("@codemirror/view");
				const view = await waitFor(() => {
					const editor =
						rendered.container.querySelector<HTMLElement>(".cm-editor");
					const found = editor ? EditorView.findFromDOM(editor) : null;
					if (!found) throw new Error("editor view not found");
					return found;
				});
				return { ...rendered, view };
			}

			async function typeAndStartSave(
				view: Awaited<ReturnType<typeof openEditor>>["view"],
			) {
				act(() => {
					view.dispatch({ changes: { from: 0, insert: "x" } });
				});
				const save = screen.getByRole("button", { name: "Save" });
				await waitFor(() => {
					expect(greyed(save)).toBe(false);
				});
				fireEvent.click(save);
				await screen.findByRole("button", { name: "Saving..." });
			}

			test("keeps the edits of the editor that reopened the file", async () => {
				const server = slowServer("alpha\n");
				const first = await openEditor();
				await typeAndStartSave(first.view);
				// A back gesture closes the editor while it saves.
				first.unmount();

				const second = await openEditor();
				await waitFor(() => {
					expect(second.view.state.doc.toString()).toBe("xalpha\n");
				});
				act(() => {
					second.view.dispatch({ changes: { from: 0, insert: "Q" } });
				});
				await screen.findByText("Unsaved changes");

				await act(async () => {
					server.release();
				});
				window.dispatchEvent(new Event("pagehide"));

				expect(readDraft(REPO, PATH)?.text).toBe("Qxalpha\n");
			});

			test("keeps its own older edits out of the reopened editor's draft", async () => {
				const server = slowServer("alpha\n");
				const first = await openEditor();
				await typeAndStartSave(first.view);
				act(() => {
					first.view.dispatch({ changes: { from: 0, insert: "y" } });
				});
				first.unmount();

				const second = await openEditor();
				fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
				await waitFor(() => {
					expect(second.view.state.doc.toString()).toBe("yxalpha\n");
				});
				act(() => {
					second.view.dispatch({ changes: { from: 0, insert: "Q" } });
				});

				await act(async () => {
					server.release();
				});
				window.dispatchEvent(new Event("pagehide"));

				expect(readDraft(REPO, PATH)?.text).toBe("Qyxalpha\n");
			});

			test("keeps the reopened editor's newer edits when its older draft is what was saved", async () => {
				const server = slowServer("alpha\n", { writesOnArrival: false });
				const first = await openEditor();
				await typeAndStartSave(first.view);
				first.unmount();

				// The file reopens before the save reaches the disk, so the closed
				// editor's edits come back as a draft.
				const second = await openEditor();
				fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
				await waitFor(() => {
					expect(second.view.state.doc.toString()).toBe("xalpha\n");
				});
				act(() => {
					second.view.dispatch({ changes: { from: 0, insert: "Q" } });
				});

				await act(async () => {
					server.release();
				});
				window.dispatchEvent(new Event("pagehide"));

				expect(readDraft(REPO, PATH)?.text).toBe("Qxalpha\n");
			});

			test("leaves a discarded draft discarded", async () => {
				const server = slowServer("alpha\n");
				const first = await openEditor();
				await typeAndStartSave(first.view);
				act(() => {
					first.view.dispatch({ changes: { from: 0, insert: "y" } });
				});
				// As the page's Discard does: drop the draft, then close the editor.
				clearDraft(REPO, PATH);
				first.unmount();

				await act(async () => {
					server.release();
				});
				await pause(PAUSE_MS);

				expect(readDraft(REPO, PATH)).toBeNull();
			});
		});

		test("keeps the draft at once when the page hides", async () => {
			const { view } = await renderEditable("alpha\n");
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "x" } });
			});

			const visibility = Object.getOwnPropertyDescriptor(
				document,
				"visibilityState",
			);
			Object.defineProperty(document, "visibilityState", {
				configurable: true,
				get: () => "hidden",
			});
			try {
				document.dispatchEvent(new Event("visibilitychange"));
			} finally {
				if (visibility) {
					Object.defineProperty(document, "visibilityState", visibility);
				} else {
					delete (document as { visibilityState?: unknown }).visibilityState;
				}
			}

			expect(readDraft(REPO, PATH)?.text).toBe("xalpha\n");
		});

		test("keeps the draft at once when the page is left", async () => {
			const { view } = await renderEditable("alpha\n");
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "x" } });
			});

			window.dispatchEvent(new Event("pagehide"));

			expect(readDraft(REPO, PATH)?.text).toBe("xalpha\n");
		});

		test("keeps the draft at once when the editor closes", async () => {
			const { view, unmount } = await renderEditable("alpha\n");
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "x" } });
			});

			unmount();

			expect(readDraft(REPO, PATH)?.text).toBe("xalpha\n");
		});

		test("says so when a draft cannot be kept", async () => {
			// A full store: reads find nothing and every write is refused.
			const full = {
				length: 0,
				key: () => null,
				getItem: () => null,
				removeItem: () => {},
				setItem: () => {
					throw new DOMException("Storage is full", "QuotaExceededError");
				},
			};
			const original = Object.getOwnPropertyDescriptor(window, "localStorage");
			Object.defineProperty(window, "localStorage", {
				configurable: true,
				value: full,
			});
			try {
				const { view } = await renderEditable("alpha\n");
				act(() => {
					view.dispatch({ changes: { from: 0, insert: "x" } });
				});
				act(() => {
					window.dispatchEvent(new Event("pagehide"));
				});

				expect(
					await screen.findByText(
						"This browser couldn't keep a copy of your unsaved edits, so save before leaving the file.",
					),
				).toBeDefined();
			} finally {
				if (original) {
					Object.defineProperty(window, "localStorage", original);
				} else {
					delete (window as { localStorage?: Storage }).localStorage;
				}
			}
		});

		test("offers a draft back when the file is reopened", async () => {
			writeDraft(REPO, PATH, {
				text: "edited\n",
				baseHash: hashText("alpha\n"),
			});

			const { view } = await renderEditable("alpha\n");

			await screen.findByText(
				"Unsaved edits from earlier are kept for this file. Restore or discard them to keep editing.",
			);
			fireEvent.click(screen.getByRole("button", { name: "Restore" }));

			await waitFor(() => {
				expect(view.state.doc.toString()).toBe("edited\n");
			});
			await screen.findByText("Unsaved changes");
		});

		test("keeps the buffer read-only and the draft untouched until the offer is answered", async () => {
			const draft = { text: "edited\n", baseHash: hashText("alpha\n") };
			writeDraft(REPO, PATH, draft);

			const { view } = await renderEditable("alpha\n");
			await screen.findByRole("button", { name: "Restore" });
			await waitFor(() => {
				expect(view.state.readOnly).toBe(true);
			});
			expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");

			// Even a change that gets through leaves the older draft alone.
			act(() => {
				view.dispatch({ changes: { from: 0, insert: "y" } });
			});
			await pause(PAUSE_MS);
			expect(readDraft(REPO, PATH)).toEqual(draft);
			expect(screen.queryByRole("button", { name: "Restore" }) === null).toBe(
				false,
			);

			fireEvent.click(screen.getByRole("button", { name: "Restore" }));
			await waitFor(() => {
				expect(view.state.readOnly).toBe(false);
			});
		});

		test("says so when the file has changed since the draft", async () => {
			writeDraft(REPO, PATH, {
				text: "edited\n",
				baseHash: hashText("alpha\n"),
			});

			await renderEditable("alpha, as an agent left it\n");

			expect(
				await screen.findByText(
					"Unsaved edits from earlier are kept for this file, but the file has changed since. Restoring puts your edited version in place of the current one.",
				),
			).toBeDefined();
		});

		test("offers no draft when the server refuses writes, and keeps it for later", async () => {
			const draft = { text: "edited\n", baseHash: hashText("alpha\n") };
			writeDraft(REPO, PATH, draft);
			globalThis.fetch = (async () =>
				new Response("alpha\n", {
					headers: { "x-file-mtime-ms": "1" },
				})) as unknown as typeof fetch;

			const props = { filePath: PATH, repo: REPO };
			const { container, rerender } = render(<TextFileEditor {...props} />);
			// The server's refusal can arrive after the file has loaded.
			await screen.findByRole("button", { name: "Restore" });

			rerender(
				<TextFileEditor
					{...props}
					readOnly
					readOnlyLabel="Read-only: writes are disabled"
				/>,
			);

			await waitFor(() => {
				expect(screen.queryByRole("button", { name: "Restore" }) === null).toBe(
					true,
				);
			});
			expect(container.querySelector(".text-file-editor-notice") === null).toBe(
				true,
			);
			expect(readDraft(REPO, PATH)).toEqual(draft);
		});

		test("waits for the server to allow writes before offering a draft", async () => {
			const draft = { text: "edited\n", baseHash: hashText("alpha\n") };
			writeDraft(REPO, PATH, draft);
			globalThis.fetch = (async () =>
				new Response("alpha\n", {
					headers: { "x-file-mtime-ms": "1" },
				})) as unknown as typeof fetch;
			const { EditorView } = await import("@codemirror/view");
			function isReadOnly(container: HTMLElement) {
				const editor = container.querySelector<HTMLElement>(".cm-editor");
				return editor ? EditorView.findFromDOM(editor)?.state.readOnly : null;
			}

			// Until the server answers, the file opens read-only, without
			// claiming that writes are disabled.
			const props = { filePath: PATH, repo: REPO };
			const { container, rerender } = render(
				<TextFileEditor
					{...props}
					readOnly
					readOnlyLabel={WRITES_UNKNOWN_LABEL}
				/>,
			);
			await waitFor(() => {
				expect(isReadOnly(container)).toBe(true);
			});
			expect(screen.getByText(WRITES_UNKNOWN_LABEL)).toBeDefined();
			expect(screen.queryByRole("button", { name: "Restore" }) === null).toBe(
				true,
			);
			expect(greyed(screen.getByRole("button", { name: "Save" }))).toBe(true);

			// An answer that allows writes brings the offer, which holds the
			// buffer until it is answered.
			rerender(<TextFileEditor {...props} />);
			await screen.findByRole("button", { name: "Restore" });
			await waitFor(() => {
				expect(isReadOnly(container)).toBe(true);
			});
			expect(readDraft(REPO, PATH)).toEqual(draft);
		});

		test("discarding the offer drops the draft and unlocks the buffer", async () => {
			writeDraft(REPO, PATH, {
				text: "edited\n",
				baseHash: hashText("alpha\n"),
			});

			const { view } = await renderEditable("alpha\n");

			fireEvent.click(await screen.findByRole("button", { name: "Discard" }));

			expect(readDraft(REPO, PATH)).toBeNull();
			expect(view.state.doc.toString()).toBe("alpha\n");
			await waitFor(() => {
				expect(view.state.readOnly).toBe(false);
			});
		});
	});

	test("reports unsaved edits to its page", async () => {
		const reports: boolean[] = [];
		globalThis.fetch = (async (_input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				return new Response(JSON.stringify({ mtimeMs: 2 }), {
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("alpha\n", { headers: { "x-file-mtime-ms": "1" } });
		}) as unknown as typeof fetch;

		const { container } = render(
			<TextFileEditor
				filePath="notes.md"
				repo="test-repo"
				onDirtyChange={(dirty) => reports.push(dirty)}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);

		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "x" } });
		});
		await waitFor(() => {
			expect(reports.at(-1)).toBe(true);
		});

		const save = screen.getByRole("button", { name: "Save" });
		await waitFor(() => {
			expect(greyed(save)).toBe(false);
		});
		fireEvent.click(save);
		await waitFor(() => {
			expect(reports.at(-1)).toBe(false);
		});
	});

	test("keeps an LF file in LF", async () => {
		expect(await editAndSave("alpha\nbeta\n")).toBe("new line\nalpha\nbeta\n");
	});
});

describe("when the server doesn't answer", () => {
	const originalFetch = globalThis.fetch;
	const timings = { ...answerTimings };

	beforeEach(() => {
		answerTimings.probeAfterMs = 20;
		answerTimings.probeLimitMs = 20;
		globalThis.localStorage.clear();
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
		Object.assign(answerTimings, timings);
	});

	// A request that is never answered, though it stops when aborted, as a
	// request to a computer that has gone to sleep does.
	function unanswered(init?: RequestInit): Promise<Response> {
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () =>
				reject(new DOMException("The operation was aborted.", "AbortError")),
			);
		});
	}

	function file(text: string) {
		return new Response(text, { headers: { "x-file-mtime-ms": "1" } });
	}

	// The editor in the app, under the error banner, which says that a write
	// got no answer.
	function renderInApp(editor: ReactNode) {
		return render(<ErrorBannerProvider>{editor}</ErrorBannerProvider>);
	}

	// Whether the write's message shows in the banner, which floats over the
	// page, rather than in the editor, where it would push the text down.
	function saidInBanner(container: HTMLElement) {
		return (
			screen
				.getByRole("alert")
				.textContent?.includes(WRITE_UNANSWERED_MESSAGE) &&
			container.querySelector(".text-file-editor-error") === null
		);
	}

	test("says in place of the text that the server couldn't be reached, and loads it from Try again", async () => {
		let answering = false;
		globalThis.fetch = (async (_input: string, init?: RequestInit) =>
			answering
				? file("alpha\n")
				: unanswered(init)) as unknown as typeof fetch;
		const reloads: number[] = [];
		const { container } = renderInApp(
			<TextFileEditor
				filePath="notes.md"
				repo="test-repo"
				onReload={() => reloads.push(1)}
			/>,
		);

		await screen.findByText(SERVER_UNREACHABLE_MESSAGE);
		expect(
			screen.getByText(
				"The computer running Rift may be asleep or off the tailnet",
			),
		).toBeDefined();
		expect(screen.queryByText("Loading...")).toBeNull();

		answering = true;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => {
			expect(container.querySelector(".cm-content")?.textContent).toBe("alpha");
		});
		expect(screen.queryByText(SERVER_UNREACHABLE_MESSAGE)).toBeNull();
		// The page reads the file's changes afresh with it.
		expect(reloads.length).toBe(1);
	});

	// Opens the file, read with `read`, and saves an edit to it with `save`,
	// while the server's health answers with `health`.
	async function renderAndEdit(
		read: (init?: RequestInit) => Promise<Response>,
		save: (init?: RequestInit) => Promise<Response>,
		health: (init?: RequestInit) => Promise<Response> = unanswered,
	) {
		const saves: unknown[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				saves.push(JSON.parse(init.body as string));
				return save(init);
			}
			if (String(input).includes("/api/health")) return health(init);
			return read(init);
		}) as unknown as typeof fetch;
		const calls: unknown[][] = [];
		const rendered = renderInApp(
			<TextFileEditor
				filePath="notes.md"
				repo="test-repo"
				onSaved={(...args) => calls.push(args)}
			/>,
		);
		await waitFor(() => {
			expect(rendered.container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			rendered.container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "x" } });
		});
		fireEvent.click(await enabledButton("Save"));
		return { ...rendered, view, saves, calls };
	}

	test("keeps the edits when a save gets no answer, and takes the save as made once the file holds them", async () => {
		let written = "alpha\n";
		let releaseRead = () => {};
		const readHeld = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		let reads = 0;
		let asked = 0;
		const { container, view, calls } = await renderAndEdit(
			async () => {
				reads += 1;
				if (reads > 1) await readHeld;
				// The file's modification time comes with it, as on a load.
				return new Response(written, {
					headers: { "x-file-mtime-ms": reads > 1 ? "2" : "1" },
				});
			},
			(init) => {
				// The server writes the file, but its answer never comes.
				written = JSON.parse(init?.body as string).content;
				return unanswered(init);
			},
			// The server stops answering while the save is out, and answers
			// again while the file is read afresh.
			async (init) => {
				asked += 1;
				return asked === 1 ? unanswered(init) : new Response("{}");
			},
		);

		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		expect(saidInBanner(container)).toBe(true);
		expect(view.state.doc.toString()).toBe("xalpha\n");
		expect(barStatus(container)).toBe("Unsaved changes");
		// The save goes on while the file is read afresh.
		expect(screen.getByRole("button", { name: "Saving..." })).toBeDefined();

		await act(async () => {
			releaseRead();
		});
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});
		expect(view.state.doc.toString()).toBe("xalpha\n");
		expect(readDraft("test-repo", "notes.md")).toBeNull();
		// The page reads the file's changes afresh.
		expect(calls).toEqual([[]]);
	});

	test("offers Save again only once the file has been read afresh, so a second save cannot race the first", async () => {
		let releaseRead = () => {};
		const readHeld = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		let reads = 0;
		const { container, saves } = await renderAndEdit(
			async () => {
				reads += 1;
				if (reads > 1) await readHeld;
				return file("alpha\n");
			},
			(init) => unanswered(init),
			async (init) => (reads > 1 ? new Response("{}") : unanswered(init)),
		);
		await screen.findByText(WRITE_UNANSWERED_MESSAGE);

		const action = container.querySelector(
			".text-file-editor-action",
		) as HTMLElement;
		expect(action.textContent).toBe("Saving...");
		expect(greyed(action)).toBe(true);
		fireEvent.click(action);
		expect(saves.length).toBe(1);

		// The file doesn't hold the edits, so they stay unsaved, and Save is
		// offered again.
		await act(async () => {
			releaseRead();
		});
		await enabledButton("Save");
		expect(barStatus(container)).toBe("Unsaved changes");
	});

	test("takes no modification time from a file read afresh without one", async () => {
		let written = "alpha\n";
		let reads = 0;
		let asked = 0;
		const { container, saves } = await renderAndEdit(
			async () => {
				reads += 1;
				return reads === 1 ? file(written) : new Response(written);
			},
			(init) => {
				written = JSON.parse(init?.body as string).content;
				return unanswered(init);
			},
			async (init) => {
				asked += 1;
				return asked === 1 ? unanswered(init) : new Response("{}");
			},
		);
		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		await waitFor(() => {
			expect(barStatus(container)).toBe("");
		});

		// The save names the time the file was loaded with, not 0.
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		act(() => {
			view?.dispatch({ changes: { from: 0, insert: "y" } });
		});
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(saves.length).toBe(2);
		});
		expect((saves[1] as { expectedMtimeMs: number }).expectedMtimeMs).toBe(1);
	});

	test("keeps the edits unsaved, and as a draft, when the file doesn't hold them", async () => {
		const { container, view, saves, calls } = await renderAndEdit(
			async () => file("alpha\n"),
			(init) => unanswered(init),
		);

		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		expect(saidInBanner(container)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(view.state.doc.toString()).toBe("xalpha\n");
		expect(barStatus(container)).toBe("Unsaved changes");
		expect(readDraft("test-repo", "notes.md")?.text).toBe("xalpha\n");
		expect(calls).toEqual([]);

		// Saving again names the file as it was loaded.
		fireEvent.click(await enabledButton("Save"));
		await waitFor(() => {
			expect(saves.length).toBe(2);
		});
		expect(saves[1]).toEqual(saves[0]);
	});

	test("has the page read the file's changes afresh when a stage gets no answer, and keeps the selection", async () => {
		globalThis.fetch = (async (input: string, init?: RequestInit) =>
			init?.method === "POST" || String(input).includes("/api/health")
				? unanswered(init)
				: file("a\nB\nc\n")) as unknown as typeof fetch;
		const rereads: number[] = [];
		const { container } = renderInApp(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\n"}
				changeDiff={B_MODIFIED_DIFF}
				changeType="modified"
				onStaged={() => {}}
				onUnanswered={() => rereads.push(1)}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		selectLines(view, 2);
		const selection = view.state.selection;

		fireEvent.click(await enabledButton("Stage selection"));

		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		expect(saidInBanner(container)).toBe(true);
		expect(rereads.length).toBe(1);
		expect(view.state.selection.eq(selection)).toBe(true);
		expect(view.state.doc.toString()).toBe("a\nB\nc\n");
	});

	test("keeps the index's text, and has the page read afresh what an unstage with no answer may have changed", async () => {
		const reads: string[] = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (init?.method === "POST") return unanswered(init);
			if (String(input).includes("/api/health")) return unanswered(init);
			reads.push(String(input));
			return new Response("a\nB\nc\n");
		}) as unknown as typeof fetch;
		const rereads: number[] = [];
		const { container } = renderInApp(
			<TextFileEditor
				filePath="notes.txt"
				repo="test-repo"
				comparisonContent={"a\nb\nc\n"}
				changeDiff={B_MODIFIED_DIFF}
				changeType="modified"
				staged
				onUnstaged={() => {}}
				onUnanswered={() => rereads.push(1)}
			/>,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const { EditorView } = await import("@codemirror/view");
		const editorElement = container.querySelector(".cm-editor") as HTMLElement;
		const view = EditorView.findFromDOM(editorElement);
		if (!view) throw new Error("editor view not found");
		selectLines(view, 2);

		fireEvent.click(await enabledButton("Unstage selection"));

		await screen.findByText(WRITE_UNANSWERED_MESSAGE);
		expect(saidInBanner(container)).toBe(true);
		expect(rereads.length).toBe(1);
		// The text stays on screen, in the same editor, unread again, until
		// the page hands it over.
		expect(reads.length).toBe(1);
		expect(container.querySelector(".text-file-editor-message")).toBeNull();
		expect(container.querySelector(".cm-editor") === editorElement).toBe(true);
		expect(view.state.doc.toString()).toBe("a\nB\nc\n");
	});

	test("leaves room under the text for what the page draws over its foot", async () => {
		globalThis.fetch = (async () => file("alpha\n")) as unknown as typeof fetch;
		const { container, rerender } = renderInApp(
			<TextFileEditor filePath="notes.md" repo="test-repo" />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		const surface = () =>
			container.querySelector(".text-file-editor-surface") as HTMLElement;
		expect(surface().style.getPropertyValue("--editor-foot-inset")).toBe("0px");

		rerender(
			<ErrorBannerProvider>
				<TextFileEditor filePath="notes.md" repo="test-repo" footInset={72} />
			</ErrorBannerProvider>,
		);

		expect(surface().style.getPropertyValue("--editor-foot-inset")).toBe(
			"72px",
		);
	});
});

describe("pull to refresh", () => {
	const originalFetch = globalThis.fetch;
	const originalConfirm = window.confirm;
	let contentUrls: string[] = [];
	let onDisk = "";
	// While set, a load waits for it before it answers.
	let holdLoad: Promise<void> | null = null;

	beforeEach(() => {
		contentUrls = [];
		onDisk = "alpha\nbeta\n";
		holdLoad = null;
		globalThis.fetch = (async (input: string) => {
			contentUrls.push(input);
			if (holdLoad) await holdLoad;
			return new Response(onDisk, { headers: { "x-file-mtime-ms": "1" } });
		}) as unknown as typeof fetch;
	});

	afterEach(() => {
		cleanup();
		globalThis.fetch = originalFetch;
		window.confirm = originalConfirm;
	});

	async function renderEditor(
		props: Partial<Parameters<typeof TextFileEditor>[0]> = {},
	) {
		const { container } = render(
			<TextFileEditor filePath="notes.txt" repo="test-repo" {...props} />,
		);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		return container;
	}

	function touch(target: Element, type: string, y: number | null) {
		const event = new Event(type, { bubbles: true });
		Object.defineProperty(event, "touches", {
			value: y === null ? [] : [{ identifier: 0, clientX: 50, clientY: y }],
		});
		act(() => {
			target.dispatchEvent(event);
		});
	}

	// A finger drawn down 300px over the text, which is past the threshold.
	function pull(container: HTMLElement) {
		const text = container.querySelector(".cm-line") as Element;
		touch(text, "touchstart", 100);
		touch(text, "touchmove", 110);
		touch(text, "touchmove", 410);
		touch(text, "touchend", null);
	}

	const indicatorState = (container: HTMLElement) =>
		(container.querySelector(".text-file-editor-pull-indicator") as HTMLElement)
			.dataset.state;

	async function shownText(container: HTMLElement) {
		const { EditorView } = await import("@codemirror/view");
		const editor = container.querySelector<HTMLElement>(".cm-editor");
		return editor ? EditorView.findFromDOM(editor)?.state.doc.toString() : null;
	}

	test("reloads as the menu's Reload does, spinning until the reload answers", async () => {
		let reloads = 0;
		const container = await renderEditor({
			onReload: () => {
				reloads += 1;
			},
		});
		onDisk = "theirs\n";
		let answer = () => {};
		holdLoad = new Promise((resolve) => {
			answer = resolve;
		});

		pull(container);

		await waitFor(() => expect(contentUrls.length).toBe(2));
		expect(contentUrls[1]).toContain("_reload=1");
		expect(reloads).toBe(1);
		expect(indicatorState(container)).toBe("refreshing");

		await act(async () => {
			answer();
		});
		await waitFor(() => expect(indicatorState(container)).toBe("done"));
		expect(await shownText(container)).toBe("theirs\n");
	});

	test("spins until the reloaded text's changes are drawn, not only until the text loads", async () => {
		// The page rereads the file's diff on a reload, and hands it over once
		// it lands, as FilesPage does.
		let handOver = () => {};
		function Page() {
			const [diffLoading, setDiffLoading] = useState(false);
			handOver = () => setDiffLoading(false);
			return (
				<TextFileEditor
					filePath="notes.txt"
					repo="test-repo"
					onReload={() => setDiffLoading(true)}
					{...(diffLoading
						? { changeDiffLoading: true }
						: {
								comparisonContent: "alpha\nbeta\n",
								changeDiff:
									onDisk === "alpha\nbeta\n"
										? ""
										: "@@ -1,2 +1,2 @@\n-alpha\n+ALPHA\n beta\n",
								changeType: "modified" as const,
							})}
				/>
			);
		}
		const { container } = render(<Page />);
		await waitFor(() => {
			expect(container.querySelector(".cm-content")).not.toBeNull();
		});
		onDisk = "ALPHA\nbeta\n";

		pull(container);

		await waitFor(() => expect(contentUrls.length).toBe(2));
		// The text has loaded, but its changes have not.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(await shownText(container)).toBe("ALPHA\nbeta\n");
		expect(container.querySelector(".cm-changedLine--added")).toBeNull();
		expect(indicatorState(container)).toBe("refreshing");

		act(() => handOver());

		await waitFor(() => expect(indicatorState(container)).toBe("done"));
		expect(container.querySelector(".cm-changedLine--added")?.textContent).toBe(
			"ALPHA",
		);
	});

	for (const props of [
		{ staged: false, label: "Stage the change at line 1", method: "stage" },
		{ staged: true, label: "Unstage the change at line 1", method: "unstage" },
	]) {
		test(`neither a pull nor Reload starts while a change is being ${props.method}d`, async () => {
			onDisk = "ALPHA\nbeta\n";
			// The stage or unstage is held back until released.
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const writes: string[] = [];
			globalThis.fetch = (async (input: string, init?: RequestInit) => {
				if (init?.method === "POST") {
					writes.push(input);
					await held;
					return new Response(JSON.stringify({ files: [] }), {
						headers: { "Content-Type": "application/json" },
					});
				}
				contentUrls.push(input);
				return new Response(onDisk, { headers: { "x-file-mtime-ms": "1" } });
			}) as unknown as typeof fetch;
			const container = await renderEditor({
				staged: props.staged,
				comparisonContent: "alpha\nbeta\n",
				changeDiff: "@@ -1,2 +1,2 @@\n-alpha\n+ALPHA\n beta\n",
				changeType: "modified",
				onStaged: () => {},
				onUnstaged: () => {},
			});

			fireEvent.click(await enabledButton(props.label));
			await waitFor(() => expect(writes.length).toBe(1));
			pull(container);
			fireEvent.click(screen.getByRole("button", { name: "More actions" }));
			const reload = screen.getByRole("menuitem", { name: "Reload" });
			expect(greyed(reload)).toBe(true);
			fireEvent.click(reload);

			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(contentUrls.length).toBe(1);
			expect(indicatorState(container)).toBe("hidden");

			await act(async () => {
				release();
			});
		});
	}

	test("asks before discarding unsaved edits, as Reload does", async () => {
		const container = await renderEditor();
		const { EditorView } = await import("@codemirror/view");
		const view = EditorView.findFromDOM(
			container.querySelector(".cm-editor") as HTMLElement,
		);
		if (!view) throw new Error("editor view not found");
		act(() => {
			view.dispatch({ changes: { from: 0, insert: "mine " } });
		});
		const asked: string[] = [];
		window.confirm = (message?: string) => {
			asked.push(String(message));
			return false;
		};

		pull(container);

		expect(asked).toEqual(["Discard unsaved changes?"]);
		expect(contentUrls.length).toBe(1);
		expect(view.state.doc.toString()).toBe("mine alpha\nbeta\n");
		expect(indicatorState(container)).toBe("hidden");

		window.confirm = () => true;
		onDisk = "theirs\n";
		// The indicator finishes going back before another pull can start.
		await new Promise((resolve) => setTimeout(resolve, 250));
		pull(container);
		await waitFor(async () =>
			expect(await shownText(container)).toBe("theirs\n"),
		);
	});

	test("does nothing when the text is scrolled down", async () => {
		const container = await renderEditor();
		const scroller = container.querySelector(".cm-scroller") as HTMLElement;
		Object.defineProperty(scroller, "scrollTop", { value: 40 });

		pull(container);

		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(contentUrls.length).toBe(1);
		expect(indicatorState(container)).toBe("hidden");
	});
});
