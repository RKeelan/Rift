import "./DiffViewer.css";

interface DiffViewerProps {
	diff: string;
}

/**
 * The class of each of a unified diff's lines. Header lines, which run from a
 * `diff` line to the first `@@` hunk header, are left plain; within a hunk the
 * first character says what a line is, so a removed `--` line is not taken
 * for a `---` header.
 */
function lineClasses(lines: string[]): string[] {
	let inHunk = false;
	return lines.map((line) => {
		if (line.startsWith("@@")) {
			inHunk = true;
			return "diff-line diff-hunk";
		}
		if (line.startsWith("diff ")) inHunk = false;
		if (!inHunk) return "diff-line";
		if (line.startsWith("+")) return "diff-line diff-add";
		if (line.startsWith("-")) return "diff-line diff-remove";
		return "diff-line";
	});
}

export function DiffViewer({ diff }: DiffViewerProps) {
	if (!diff) {
		return null;
	}

	const lines = diff.split("\n");
	const classes = lineClasses(lines);

	return (
		<pre className="diff-viewer">
			<span className="diff-viewer-lines">
				{lines.map((line, i) => (
					// eslint-disable-next-line react/no-array-index-key -- diff lines are static and never reordered
					<span key={`${i}`} className={classes[i]}>
						{line}
						{"\n"}
					</span>
				))}
			</span>
		</pre>
	);
}
