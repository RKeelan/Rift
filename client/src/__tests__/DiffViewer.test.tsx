import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { DiffViewer } from "../components/DiffViewer.tsx";

afterEach(cleanup);

const SAMPLE_DIFF = `--- a/src/index.ts
+++ b/src/index.ts
@@ -1,3 +1,4 @@
 import express from "express";
+import cors from "cors";
 const app = express();
-app.listen(3000);
+app.listen(8080);`;

describe("DiffViewer", () => {
	test("returns null for empty diff string", () => {
		const { container } = render(<DiffViewer diff="" />);
		expect(container.innerHTML).toBe("");
	});

	test("renders a <pre> element with diff-viewer class", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const pre = container.querySelector("pre.diff-viewer");
		expect(pre).not.toBeNull();
	});

	test("renders added lines with diff-add class", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const addLines = container.querySelectorAll(".diff-add");
		// Two added lines: +import cors and +app.listen(8080)
		expect(addLines.length).toBe(2);
		expect(addLines[0].textContent).toContain('+import cors from "cors";');
		expect(addLines[1].textContent).toContain("+app.listen(8080);");
	});

	test("renders removed lines with diff-remove class", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const removeLines = container.querySelectorAll(".diff-remove");
		// One removed line: -app.listen(3000)
		expect(removeLines.length).toBe(1);
		expect(removeLines[0].textContent).toContain("-app.listen(3000);");
	});

	test("renders hunk headers with diff-hunk class", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const hunkLines = container.querySelectorAll(".diff-hunk");
		expect(hunkLines.length).toBe(1);
		expect(hunkLines[0].textContent).toContain("@@ -1,3 +1,4 @@");
	});

	test("does not apply diff-add to +++ header lines", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const addLines = container.querySelectorAll(".diff-add");
		for (const line of addLines) {
			expect(line.textContent).not.toContain("+++");
		}
	});

	test("does not apply diff-remove to --- header lines", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const removeLines = container.querySelectorAll(".diff-remove");
		for (const line of removeLines) {
			expect(line.textContent).not.toContain("---");
		}
	});

	test("renders plain (context) lines with only diff-line class", () => {
		const { container } = render(<DiffViewer diff={SAMPLE_DIFF} />);
		const allLines = container.querySelectorAll(".diff-line");
		const contextLines = Array.from(allLines).filter(
			(el) =>
				!el.classList.contains("diff-add") &&
				!el.classList.contains("diff-remove") &&
				!el.classList.contains("diff-hunk"),
		);
		// Context lines: --- a/..., +++ b/..., " import express", " const app"
		expect(contextLines.length).toBe(4);
	});

	test("renders plain text content for non-diff strings", () => {
		const plainText = "Just some regular text\nwith multiple lines";
		const { container } = render(<DiffViewer diff={plainText} />);
		const pre = container.querySelector("pre.diff-viewer");
		expect(pre).not.toBeNull();
		expect(pre?.textContent).toContain("Just some regular text");
		// No coloured lines
		expect(container.querySelectorAll(".diff-add").length).toBe(0);
		expect(container.querySelectorAll(".diff-remove").length).toBe(0);
		expect(container.querySelectorAll(".diff-hunk").length).toBe(0);
	});

	test("does not style dash-prefixed plain text as removals", () => {
		const plainText = "- first bullet\n- second bullet\nplain line";
		const { container } = render(<DiffViewer diff={plainText} />);

		expect(container.querySelectorAll(".diff-remove").length).toBe(0);
		expect(container.querySelector("pre.diff-viewer")?.textContent).toContain(
			"- first bullet",
		);
	});

	test("colours the lines of a file the commit added", () => {
		const diff = [
			"diff --git a/new.txt b/new.txt",
			"new file mode 100644",
			"index 0000000..3b18e51",
			"--- /dev/null",
			"+++ b/new.txt",
			"@@ -0,0 +1,2 @@",
			"+one",
			"+two",
		].join("\n");
		const { container } = render(<DiffViewer diff={diff} />);

		const added = container.querySelectorAll(".diff-add");
		expect(Array.from(added, (line) => line.textContent)).toEqual([
			"+one\n",
			"+two\n",
		]);
		expect(container.querySelectorAll(".diff-remove").length).toBe(0);
	});

	test("colours a removed -- line and an added ++ line", () => {
		const diff = [
			"--- a/notes.md",
			"+++ b/notes.md",
			"@@ -1,2 +1,2 @@",
			" title",
			"----",
			"++++",
		].join("\n");
		const { container } = render(<DiffViewer diff={diff} />);

		expect(container.querySelector(".diff-remove")?.textContent).toBe("----\n");
		expect(container.querySelector(".diff-add")?.textContent).toBe("++++\n");
	});
});
