import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { Router } from "express";
import { deletionStagingLine } from "shared";
import { failureRefusal } from "../failure.js";
import { gitLog, gitStatus, type StatusFile } from "../gitOutput.js";
import {
	PATH_FORBIDDEN,
	type RepoRoot,
	resolveRepoInRoots,
	resolveSafePath,
} from "../pathUtils.js";
import { type LocatedRepo, locateRepo, repoRefusal } from "../gitRepo.js";
import { gitText, runGit } from "../runGit.js";
import { type Refusal, readTextFile } from "../textFile.js";

const MAX_DIFF_SIZE = 1024 * 1024; // 1 MB
// The limits /api/files/content puts on a file, which a base copy of one
// shares: its size, and how much of it is read for a NUL that marks it
// binary.
const MAX_BASE_SIZE = 1024 * 1024; // 1 MB
const BINARY_CHECK_SIZE = 8192; // 8 KB

type FileStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

interface StatusEntry {
	path: string;
	status: FileStatus;
	staged: boolean;
}

// Git's `<rev>:<path>` syntax only understands forward slashes, so a Windows
// path.relative() result has to be converted before it can name a blob.
function toGitPath(relativePath: string): string {
	return relativePath.split(path.sep).join("/");
}

function mapIndexStatus(code: string): FileStatus | null {
	switch (code) {
		case "A":
			return "added";
		case "M":
			return "modified";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		default:
			return null;
	}
}

function mapWorkingTreeStatus(code: string): FileStatus | null {
	switch (code) {
		case "M":
			return "modified";
		case "D":
			return "deleted";
		case "?":
			return "untracked";
		default:
			return null;
	}
}

function buildStatusEntries(files: StatusFile[]): StatusEntry[] {
	const entries: StatusEntry[] = [];

	for (const file of files) {
		// Staged change
		const stagedStatus = mapIndexStatus(file.index);
		if (stagedStatus) {
			entries.push({ path: file.path, status: stagedStatus, staged: true });
		}

		// Unstaged change
		const unstagedStatus = mapWorkingTreeStatus(file.workingTree);
		if (unstagedStatus) {
			entries.push({ path: file.path, status: unstagedStatus, staged: false });
		}
	}

	return entries;
}

const NOT_GIT_REPO: Refusal = {
	status: 400,
	error: {
		code: "NOT_GIT_REPO",
		message: "The working directory is not a git repository",
	},
};

// A repository that the server's user does not own, which git refuses until
// `safe.directory` names it. git's advice names it by the absolute path that
// failureRefusal shortens, which would leave a command that names nothing.
const DUBIOUS_OWNERSHIP: Refusal = {
	status: 500,
	error: {
		code: "DUBIOUS_OWNERSHIP",
		message:
			"Git refuses this repository because the server's user does not own it. To trust it, add its directory to safe.directory in git's global configuration on the server.",
	},
};

function sendNotGitRepo(res: Response): void {
	res.status(NOT_GIT_REPO.status).json({ error: NOT_GIT_REPO.error });
}

// What a command answers when it failed because git refuses the repository,
// which `locateRepo` cannot tell from its `.git` alone, or null when it
// failed for another reason.
async function refusedRepo(toplevel: string): Promise<Refusal | null> {
	const refusal = await repoRefusal(toplevel);
	if (refusal === null) return null;
	return refusal === "dubious-ownership" ? DUBIOUS_OWNERSHIP : NOT_GIT_REPO;
}

// Answers as refusedRepo says, and returns whether it did. A command that
// failed for another reason is left to the caller.
async function answeredRefusedRepo(
	repo: LocatedRepo,
	res: Response,
): Promise<boolean> {
	const refusal = await refusedRepo(repo.toplevel);
	if (refusal === null) return false;
	res.status(refusal.status).json({ error: refusal.error });
	return true;
}

// Finds the directory the request names, answering the request itself, and
// returning null, when it cannot: the name is missing or forbidden, or names
// none of a root's repositories.
async function resolveRepoDir(
	roots: RepoRoot[],
	req: Request,
	res: Response,
): Promise<string | null> {
	const repoName = req.query.repo as string;
	if (!repoName) {
		res.status(400).json({
			error: {
				code: "MISSING_REPO",
				message: "repo query parameter is required",
			},
		});
		return null;
	}
	const result = await resolveRepoInRoots(roots, repoName);
	if (!result.ok) {
		const status = result.reason === "forbidden" ? 403 : 404;
		const code = result.reason === "forbidden" ? "REPO_FORBIDDEN" : "NOT_FOUND";
		const message =
			result.reason === "forbidden"
				? "Invalid repo name"
				: "Repository not found";
		res.status(status).json({ error: { code, message } });
		return null;
	}
	return result.path;
}

// Finds the repository the request names, answering the request itself, and
// returning null, when it cannot: as resolveRepoDir cannot, or when the
// directory is not in a repository.
async function resolveGitRepo(
	roots: RepoRoot[],
	req: Request,
	res: Response,
): Promise<LocatedRepo | null> {
	const dir = await resolveRepoDir(roots, req, res);
	if (dir === null) return null;
	const repo = await locateRepo(dir);
	if (!repo) {
		sendNotGitRepo(res);
		return null;
	}
	return repo;
}

// A [start, end] pair of inclusive, 1-based line numbers naming lines in the
// working-tree file.
type LineRange = [number, number];

// Validates the optional `ranges` field on a stage request. Returns the parsed
// ranges, or null when the field is malformed so the caller can reject it.
function validateRanges(value: unknown): LineRange[] | null {
	if (!Array.isArray(value)) return null;
	const ranges: LineRange[] = [];
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2) return null;
		const [start, end] = entry;
		if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
		if (start < 1 || end < start) return null;
		ranges.push([start, end]);
	}
	return ranges;
}

function lineSelected(line: number, ranges: LineRange[]): boolean {
	for (const [start, end] of ranges) {
		if (line >= start && line <= end) return true;
	}
	return false;
}

// A changed line of a hunk, without its prefix, and the "\ No newline at end
// of file" marker that follows it when it ends its side of the file without
// one.
interface ChangedLine {
	text: string;
	marker: string | null;
}

/**
 * Rebuilds a run of a hunk, its deleted lines and the lines added directly
 * after them, keeping the lines the selection covers. The run splits into
 * units, one for each line it adds, holding that line and the deleted lines
 * that go with it by `deletionStagingLine`, or a single unit of all its
 * deleted lines when it adds none. A unit is selected through the new-file
 * line it adds or, for a pure deletion, the line it sits in front of.
 *
 * The units are written out in order, each with its deleted lines first, so
 * a deleted line that stays as context keeps its place among the lines of
 * the run on both sides of the patch. The work is linear in the run's size.
 */
function rebuildRun(
	deleted: ChangedLine[],
	added: ChangedLine[],
	firstLine: number,
	ranges: LineRange[],
	reverse: boolean,
): { body: string[]; changed: boolean; keptAddition: boolean } {
	const unitDeleted: ChangedLine[][] = Array.from(
		{ length: Math.max(added.length, 1) },
		() => [],
	);
	deleted.forEach((line, index) => {
		const pickLine = deletionStagingLine(index, added.length, firstLine);
		unitDeleted[pickLine - firstLine].push(line);
	});

	// Each line to write, with the line ending its unit's added line uses,
	// which a line of the unit that gains a newline takes too.
	const entries: { prefix: "-" | "+" | " "; line: ChangedLine; eol: string }[] =
		[];
	let changed = false;
	let keptAddition = false;
	unitDeleted.forEach((unitLines, unit) => {
		const unitAdded = added.slice(unit, unit + 1);
		const eol = unitAdded[0]?.text.endsWith("\r") ? "\r" : "";
		if (lineSelected(firstLine + unit, ranges)) {
			for (const line of unitLines) entries.push({ prefix: "-", line, eol });
			for (const line of unitAdded) entries.push({ prefix: "+", line, eol });
			changed = true;
		} else if (reverse) {
			// Unstaging leaves an unselected staged addition in the index, so it
			// stays as context to reconstruct the index side exactly, and drops an
			// unselected staged deletion, which the index omits.
			for (const line of unitAdded) entries.push({ prefix: " ", line, eol });
			keptAddition ||= unitAdded.length > 0;
		} else {
			// Staging drops an unselected addition and keeps an unselected
			// deletion as context, to reconstruct the index side exactly.
			for (const line of unitLines) entries.push({ prefix: " ", line, eol });
		}
	});

	// Where the last addition and the last context line fall, which say
	// whether a line without a newline has others after it on its side.
	let lastAddition = -1;
	let lastContext = -1;
	entries.forEach(({ prefix }, at) => {
		if (prefix === "+") lastAddition = at;
		if (prefix === " ") lastContext = at;
	});

	const body: string[] = [];
	entries.forEach(({ prefix, line, eol }, at) => {
		if (line.marker === null) {
			body.push(`${prefix}${line.text}`);
		} else if (prefix === " " && !reverse && lastAddition > at) {
			// The index's last line, kept as context, lacks a newline, but the
			// staged lines that go after it need one there.
			body.push(`-${line.text}`, line.marker, `+${line.text}${eol}`);
		} else if (prefix === "-" && reverse && lastContext > at) {
			// HEAD's last line, returning to the index, lacks a newline, but the
			// staged lines that stay after it need one there.
			body.push(`-${line.text}${eol}`);
		} else {
			body.push(`${prefix}${line.text}`, line.marker);
		}
	});
	return { body, changed, keptAddition };
}

/**
 * Rebuilds a partial patch from a `git diff` that keeps only the lines the
 * selection covers. Context lines stay context. A modified run pairs its
 * deleted and added lines in order, by `deletionStagingLine`, as the editor's
 * pick targets do, so selecting an added line stages the deleted lines that go
 * with it, and selecting the line just below a pure deletion stages the
 * deletion (see rebuildRun).
 *
 * Staging (the default) reads an index→worktree diff and reconstructs the old
 * (index) side exactly, so the patch applies cleanly with `git apply --cached`:
 * an unselected `+` is dropped, an unselected `-` becomes context. Unstaging
 * (`reverse`) reads an index→HEAD diff and reconstructs the new (index) side
 * exactly, so the patch applies cleanly with `git apply --cached --reverse`:
 * an unselected `+` becomes context, an unselected `-` is dropped. Both use
 * `--recount` to derive the hunk counts from the rebuilt body.
 *
 * A new file's diff, whether of an untracked file or a staged one, has only
 * additions. Staging part of it creates the file holding just the selected
 * lines. Unstaging part of it leaves the rest in the index, so the patch
 * reverses a change to the file rather than its creation, which git refuses
 * to reverse while lines would remain. Unstaging all of it reverses the
 * creation, which takes the file out of the index, as unstaging it whole does.
 *
 * Splitting on `\n` preserves any `\r`, keeping a CRLF working tree
 * byte-faithful. Returns null when the selection covers no change.
 */
export function buildPartialPatch(
	diff: string,
	ranges: LineRange[],
	reverse = false,
): string | null {
	if (!diff) return null;

	const hasTrailingNewline = diff.endsWith("\n");
	const lines = diff.split("\n");
	if (hasTrailingNewline) lines.pop();

	const preamble: string[] = [];
	const out: string[] = [];
	let index = 0;

	// Preamble: the file headers before the first hunk.
	while (index < lines.length && !lines[index].startsWith("@@")) {
		preamble.push(lines[index]);
		index += 1;
	}
	if (index === lines.length) return null;

	let anyChange = false;
	// Whether unstaging leaves any staged addition in the index.
	let keptAddition = false;

	// Reads the changed lines with the given prefix from `index` on, each with
	// the marker that may follow it. The preamble loop consumed the file
	// headers, so inside a hunk a line starting "+++" or "---" is a changed
	// line beginning with "++" or "--".
	function readChangedLines(prefix: "-" | "+"): ChangedLine[] {
		const read: ChangedLine[] = [];
		while (index < lines.length && lines[index].startsWith(prefix)) {
			const text = lines[index].slice(1);
			index += 1;
			let marker: string | null = null;
			if (index < lines.length && lines[index].startsWith("\\")) {
				marker = lines[index];
				index += 1;
			}
			read.push({ text, marker });
		}
		return read;
	}

	while (index < lines.length && lines[index].startsWith("@@")) {
		const header = lines[index];
		index += 1;
		const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header);
		// A hunk with no new lines, as when a file is emptied, names the line
		// before it, so its deletions sit in front of the line after that.
		let newLine = match ? Number(match[1]) + (match[2] === "0" ? 1 : 0) : 1;

		const body: string[] = [];
		let hunkChanged = false;

		while (
			index < lines.length &&
			!lines[index].startsWith("@@") &&
			!lines[index].startsWith("diff --git")
		) {
			const line = lines[index];

			if (line.startsWith("-") || line.startsWith("+")) {
				// A run: the deleted lines, then the lines added directly after them.
				const deleted = readChangedLines("-");
				const added = readChangedLines("+");
				const run = rebuildRun(deleted, added, newLine, ranges, reverse);
				body.push(...run.body);
				hunkChanged ||= run.changed;
				keptAddition ||= run.keptAddition;
				newLine += added.length;
				continue;
			}

			// A context line, present on both sides, or the marker that follows
			// one at the end of the file.
			body.push(line);
			index += 1;
			if (!line.startsWith("\\")) newLine += 1;
		}

		if (hunkChanged) {
			out.push(header, ...body);
			anyChange = true;
		}
	}

	if (!anyChange) return null;
	const header =
		reverse && keptAddition && preamble.includes("--- /dev/null")
			? asModificationHeader(preamble)
			: preamble;
	return `${[...header, ...out].join("\n")}\n`;
}

/**
 * Turns a new file's patch headers into those of a change to the file, by
 * dropping what marks a creation: the new file's mode, the null blob it starts
 * from, and /dev/null as its old name, which the new name replaces.
 */
function asModificationHeader(preamble: string[]): string[] {
	const newName = preamble.find((line) => line.startsWith("+++ "))?.slice(4);
	return preamble.flatMap((line) => {
		if (line.startsWith("new file mode ") || line.startsWith("index ")) {
			return [];
		}
		return line === "--- /dev/null" && newName ? [`--- ${newName}`] : [line];
	});
}

/**
 * The `<from>..<to>` blob ids on a single-file diff's `index` line, or null
 * when it has none, as an empty diff does. Two diffs that name the same blobs
 * on both sides are the same diff, so their line numbers mean the same lines.
 */
function diffBlobs(diff: string): string | null {
	return /^index ([0-9a-f]+\.\.[0-9a-f]+)/m.exec(diff)?.[1] ?? null;
}

// Thrown when the diff about to be acted on is not the one the caller read
// its line numbers from.
class StaleDiffError extends Error {}

function checkDiffBlobs(diff: string, expectedBlobs: string | null): void {
	if (expectedBlobs !== null && diffBlobs(diff) !== expectedBlobs) {
		throw new StaleDiffError("The diff changed since it was read");
	}
}

/**
 * The arguments for `git <command>` with `args`, where the command prints
 * diffs, as Rift runs each diff it reads. `--no-ext-diff` and `--no-textconv`
 * keep git from running a configured program in place of its diff, as
 * `diff.external` and `GIT_EXTERNAL_DIFF` would, or a diff driver's `command`
 * or `textconv`, which a tracked `.gitattributes` can choose for any file.
 * `--submodule=short` overrides `diff.submodule`, whose `diff` starts another
 * git to diff a submodule's files, without either option, and whose `log`
 * lists the submodule's commits in place of its diff. The rest override
 * settings that change what staging or the History tab's viewer reads in the
 * text: `color.diff`; `diff.noprefix` and `diff.mnemonicPrefix`, since a
 * patch's paths need the `a/` and `b/` that `git apply` strips, and the
 * viewer knows a diff by them; and `diff.suppressBlankEmpty`, which drops the
 * space from an empty context line and has no flag of its own. Other
 * settings, such as `diff.algorithm` and `core.quotePath`, still apply.
 */
function plainDiffArgs(command: "diff" | "show", ...args: string[]): string[] {
	return [
		"-c",
		"diff.suppressBlankEmpty=false",
		command,
		"--no-ext-diff",
		"--no-textconv",
		"--submodule=short",
		"--no-color",
		"--src-prefix=a/",
		"--dst-prefix=b/",
		...args,
	];
}

/**
 * The arguments for `git diff` with `args`, as Rift runs each diff that
 * staging slices into patches or the editor draws a file's changes from:
 * plainDiffArgs's, with the context pinned against `diff.context`, since
 * `git apply` holds a hunk without context to the start or end of the file,
 * refusing a change in between and putting an inserted line at the end.
 * `--full-index` puts full blob ids on the `index` line, by which a caller
 * names the diff its line numbers came from. runGit keeps `GIT_DIFF_OPTS`,
 * which would override `--unified`, from git.
 */
function diffArgs(...args: string[]): string[] {
	return plainDiffArgs("diff", "--unified=3", "--full-index", ...args);
}

/**
 * The arguments for a tracked file's diff: the working tree's against the
 * index, or with `staged` the index's against HEAD.
 */
function trackedDiffArgs(relativePath: string, staged: boolean): string[] {
	return diffArgs(...(staged ? ["--cached"] : []), "--", relativePath);
}

/**
 * The arguments for a commit's diff of one file, as the History tab shows
 * it: plainDiffArgs's for `git show`. `--no-show-signature` overrides
 * `log.showSignature`, which would check the commit's signature with
 * `gpg.program`, `gpg.ssh.program` or `gpg.x509.program` and print the
 * result ahead of the diff, and `--root` overrides `log.showRoot`, which can
 * leave a commit with no parent without a diff. `diff.context`,
 * `diff.interHunkContext`, `diff.algorithm` and `diff.indentHeuristic` stay
 * the user's, since only a person reads this diff.
 */
function commitDiffArgs(hash: string, relativePath: string): string[] {
	return plainDiffArgs(
		"show",
		"--format=",
		"--no-show-signature",
		"--root",
		"-p",
		hash,
		"--",
		relativePath,
	);
}

/**
 * An untracked file's diff against nothing, which is the diff it would have
 * once added: a new-file patch of its lines, put through the clean filters
 * and line-ending conversion that `git add` applies.
 */
async function untrackedDiff(
	toplevel: string,
	relativePath: string,
): Promise<string> {
	// `git diff --no-index` exits 1 whenever its sides differ, which against
	// /dev/null they always do, and also when it cannot read a side, as for a
	// missing file. So exit 1 is a failure only when it comes without a diff.
	return gitText(
		toplevel,
		diffArgs("--no-index", "--", "/dev/null", toGitPath(relativePath)),
		{
			accept: ({ exitCode, stdout }) => exitCode === 1 && stdout.length > 0,
		},
	);
}

/**
 * Whether a new file's diff, as text, rebuilds exactly the file that git
 * hashed for the new side of its `index` line. Git's output reaches Rift
 * decoded as UTF-8, and a patch goes back encoded as UTF-8, so the lines of a
 * file that is not UTF-8 would be staged with their undecodable bytes
 * replaced. So would text that is not the file's at all, such as a textconv
 * driver's, or a diff read while the file was being written.
 */
export function newFileDiffIsExact(diff: string): boolean {
	const blob = /^index [0-9a-f]+\.\.([0-9a-f]+)$/m.exec(diff)?.[1];
	if (!blob) return false;

	const lines = diff.split("\n");
	let index = lines.findIndex((line) => line.startsWith("@@"));
	let text = "";
	if (index !== -1) {
		for (index += 1; index < lines.length; index += 1) {
			const line = lines[index];
			if (line.startsWith("+")) {
				text += `${line.slice(1)}\n`;
			} else if (line.startsWith("\\")) {
				text = text.slice(0, -1);
			} else if (line !== "" || index !== lines.length - 1) {
				// A new file's diff is a single hunk of additions.
				return false;
			}
		}
	}

	const content = Buffer.from(text, "utf8");
	// A SHA-256 repository names its blobs with 64 hex digits, SHA-1 with 40.
	const hash = createHash(blob.length === 64 ? "sha256" : "sha1");
	hash.update(`blob ${content.length}\0`);
	hash.update(content);
	return hash.digest("hex") === blob;
}

// Thrown when a new file's diff does not describe the file exactly, so its
// lines cannot be staged from it.
class InexactDiffError extends Error {}

/**
 * git's diff of one side of a file, as /api/git/diff answers with it, or the
 * endpoint's refusal.
 */
type DiffAnswer =
	| { diff: string; truncated: boolean; exact?: boolean }
	| Refusal;

/**
 * The index's or HEAD's copy of a file, the text /api/git/base-content
 * answers with, or the endpoint's refusal.
 */
type CopyAnswer = { content: string } | Refusal;

/**
 * A diff as /api/git/diff answers with it: cut to MAX_DIFF_SIZE, and saying
 * so. An untracked file's lines stage from its diff only when the diff, as
 * sent, describes the file exactly, which `exact` says.
 */
function diffAnswer(diff: string, untracked: boolean): DiffAnswer {
	const truncated = diff.length > MAX_DIFF_SIZE;
	return {
		diff: truncated ? diff.slice(0, MAX_DIFF_SIZE) : diff,
		truncated,
		...(untracked ? { exact: !truncated && newFileDiffIsExact(diff) } : {}),
	};
}

/**
 * An untracked file's diff against nothing, as /api/git/diff answers with it,
 * refused when there is no file to diff, as when it has gone or the path
 * names a directory.
 */
async function readUntrackedDiff(
	toplevel: string,
	relativePath: string,
): Promise<DiffAnswer> {
	try {
		return diffAnswer(await untrackedDiff(toplevel, relativePath), true);
	} catch {
		return {
			status: 404,
			error: { code: "NOT_FOUND", message: "File not found" },
		};
	}
}

/**
 * The index's copy of a file, or with `staged` HEAD's, as
 * /api/git/base-content answers with it. A copy the editor would not show,
 * one too large or binary, is refused, as /api/files/content refuses the
 * file itself, rather than sent whole. git is stopped once a copy passes the
 * size limit, so a large one is refused without being read. A copy git has
 * none of, as of a file added but not committed, or one gone from the
 * index, is refused too.
 */
async function readCopy(
	toplevel: string,
	gitPath: string,
	staged: boolean,
): Promise<CopyAnswer> {
	let content: Buffer;
	try {
		const revision = staged ? `HEAD:${gitPath}` : `:${gitPath}`;
		content = (
			await runGit(toplevel, ["show", revision], { maxOutput: MAX_BASE_SIZE })
		).stdout;
	} catch {
		return {
			status: 404,
			error: { code: "NOT_FOUND", message: "Base file not found" },
		};
	}
	if (content.length > MAX_BASE_SIZE) {
		return {
			status: 413,
			error: {
				code: "FILE_TOO_LARGE",
				message: `File exceeds maximum size of ${MAX_BASE_SIZE / (1024 * 1024)} MB`,
			},
		};
	}
	if (content.subarray(0, BINARY_CHECK_SIZE).includes(0)) {
		return {
			status: 415,
			error: { code: "BINARY_FILE", message: "Binary files are not supported" },
		};
	}
	return { content: content.toString("utf-8") };
}

/**
 * A file's change context, each part as the endpoint that reads it answers:
 * the working tree's diff against the index (against nothing while the file
 * is untracked), the index's diff against HEAD, and the index's and HEAD's
 * copies of the file. These are what both sides of an open file are drawn
 * from: the working tree is compared against the index, and the index, which
 * the staged side shows, against HEAD. No stage or unstage changes HEAD, so
 * its copy is read only when asked for.
 */
interface FileContext {
	unstagedDiff: DiffAnswer;
	stagedDiff: DiffAnswer;
	index: CopyAnswer;
	head?: CopyAnswer;
}

/**
 * Reads the `context` field of a stage or unstage request: whether it asks
 * for the file's context, and HEAD's copy with it. Returns null when the
 * field is malformed, so the caller can reject it.
 */
function validateContextRequest(
	value: unknown,
): { context: boolean; head: boolean } | null {
	if (value === undefined) return { context: false, head: false };
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	const { head } = value as { head?: unknown };
	if (head !== undefined && typeof head !== "boolean") return null;
	return { context: true, head: head === true };
}

/**
 * git's diff, as /api/git/diff answers with it, or, when git fails, the
 * refusal a stage that fails answers with, giving git's message.
 */
function readDiff(
	roots: RepoRoot[],
	toplevel: string,
	args: string[],
): Promise<DiffAnswer> {
	return gitText(toplevel, args).then(
		(diff) => diffAnswer(diff, false),
		(err: unknown) => failureRefusal("GIT_ERROR", err, toplevel, roots),
	);
}

/**
 * The repository's changes and the working tree's diff of a file, read at
 * once. Whether the file is untracked, which makes its diff the one against
 * nothing, comes from the status, so the diff read alongside it is the one
 * the caller expects, tracked unless it says otherwise, and the other is read
 * once the status shows the guess was wrong.
 */
export async function readWorkingTreeChange(
	roots: RepoRoot[],
	toplevel: string,
	relativePath: string,
	expectUntracked = false,
): Promise<{ files: StatusEntry[]; unstagedDiff: DiffAnswer }> {
	const gitPath = toGitPath(relativePath);
	const readUnstagedDiff = (untracked: boolean) =>
		untracked
			? readUntrackedDiff(toplevel, relativePath)
			: readDiff(roots, toplevel, trackedDiffArgs(relativePath, false));
	const [status, expectedDiff] = await Promise.all([
		gitStatus(toplevel),
		readUnstagedDiff(expectUntracked),
	]);
	const untracked = status.some(
		(file) => file.path === gitPath && file.workingTree === "?",
	);
	return {
		files: buildStatusEntries(status),
		unstagedDiff:
			untracked === expectUntracked
				? expectedDiff
				: await readUnstagedDiff(untracked),
	};
}

/**
 * A file's change context, its parts read at once, with the repository's
 * changes read alongside. A diff that fails is refused as a stage that fails
 * is, with git's message.
 */
async function readChangeContext(
	roots: RepoRoot[],
	toplevel: string,
	relativePath: string,
	withHead: boolean,
): Promise<{ files: StatusEntry[]; context: FileContext }> {
	const gitPath = toGitPath(relativePath);
	const [{ files, unstagedDiff }, stagedDiff, index, head] = await Promise.all([
		readWorkingTreeChange(roots, toplevel, relativePath),
		readDiff(roots, toplevel, trackedDiffArgs(relativePath, true)),
		readCopy(toplevel, gitPath, false),
		withHead ? readCopy(toplevel, gitPath, true) : undefined,
	]);
	return {
		files,
		context: {
			unstagedDiff,
			stagedDiff,
			index,
			...(head === undefined ? {} : { head }),
		},
	};
}

/**
 * The parts of a file that opening it can ask for: its text, and the parts
 * of its change context.
 */
const OPEN_PARTS = [
	"file",
	"unstagedDiff",
	"stagedDiff",
	"index",
	"head",
] as const;
type OpenPart = (typeof OPEN_PARTS)[number];
type OpenGitPart = Exclude<OpenPart, "file">;

/**
 * A file's text as /api/files/content answers with it: the text it sends, a
 * leading byte order mark and all, and the modification time it gives in its
 * header. Or the endpoint's refusal.
 */
type FileAnswer = { content: string; mtimeMs: number } | Refusal;

/** The parts of a file an open asked for, each as its endpoint answers. */
type OpenAnswer = Partial<
	Record<OpenPart, FileAnswer | DiffAnswer | CopyAnswer>
>;

/**
 * Reads the `parts` of an open request, a list separated by commas, which
 * asks for every part when it is absent. Returns null when it names anything
 * else, so the caller can reject it.
 */
function validateOpenParts(value: unknown): Set<OpenPart> | null {
	if (value === undefined) return new Set(OPEN_PARTS);
	if (typeof value !== "string") return null;
	const parts = new Set<OpenPart>();
	for (const part of value.split(",")) {
		const known = OPEN_PARTS.find((name) => name === part);
		if (known === undefined) return null;
		parts.add(known);
	}
	return parts;
}

/**
 * The git parts of a file an open asks for, read at once, each as the
 * endpoint that reads it alone answers. Outside a repository each answers
 * NOT_GIT_REPO. In a repository git refuses, every git command fails, so the
 * parts are put down to that only when every one has failed as they then
 * would, and each answers as the endpoints do for that repository then too.
 */
async function readOpenGitParts(
	roots: RepoRoot[],
	dir: string,
	filePath: string,
	resolved: string,
	parts: OpenGitPart[],
	untracked: boolean,
): Promise<(DiffAnswer | CopyAnswer)[]> {
	if (parts.length === 0) return [];
	const repo = await locateRepo(dir);
	if (!repo) return parts.map(() => NOT_GIT_REPO);

	// Like the endpoints, the git parts name the file from the repository's
	// top level, and the text from the directory.
	const { toplevel } = repo;
	const inRepo =
		toplevel === dir ? resolved : await resolveSafePath(toplevel, filePath);
	if (!inRepo) return parts.map(() => PATH_FORBIDDEN);
	const relativePath = path.relative(toplevel, inRepo);
	const gitPath = toGitPath(relativePath);
	const read = {
		unstagedDiff: () =>
			untracked
				? readUntrackedDiff(toplevel, relativePath)
				: readDiff(roots, toplevel, trackedDiffArgs(relativePath, false)),
		stagedDiff: () =>
			readDiff(roots, toplevel, trackedDiffArgs(relativePath, true)),
		index: () => readCopy(toplevel, gitPath, false),
		head: () => readCopy(toplevel, gitPath, true),
	};
	const answers = await Promise.all(parts.map((part) => read[part]()));
	const failedAsRefused = answers.every(
		(answer) =>
			"error" in answer && (answer.status === 404 || answer.status === 500),
	);
	const refusal = failedAsRefused ? await refusedRepo(toplevel) : null;
	return refusal === null ? answers : parts.map(() => refusal);
}

// Applies a patch to the index, or with `reverse` takes it out, sending it to
// git on stdin. `--whitespace=nowarn` overrides `apply.whitespace`, which
// could refuse a line with trailing whitespace, or stage it with the
// whitespace stripped.
async function applyToIndex(
	toplevel: string,
	patch: string,
	reverse: boolean,
): Promise<void> {
	await runGit(
		toplevel,
		[
			"apply",
			"--cached",
			...(reverse ? ["--reverse"] : []),
			"--recount",
			"--whitespace=nowarn",
			"-",
		],
		{ input: patch },
	);
}

// Stages the selected lines of a change by rebuilding a partial patch from the
// diff the caller read and applying it to the index. A no-op when the
// selection covers no change, so the caller can still return the current
// status. The diff it slices is the same output it checks against
// expectedBlobs, so the patch holds exactly the lines the caller picked. A new
// file's patch also creates the file, so its diff has to describe the file
// exactly.
async function applyPartialStage(
	toplevel: string,
	diff: string,
	ranges: LineRange[],
	expectedBlobs: string | null,
	newFile: boolean,
): Promise<void> {
	checkDiffBlobs(diff, expectedBlobs);
	if (newFile && !newFileDiffIsExact(diff)) {
		throw new InexactDiffError("Git's diff does not describe the file exactly");
	}
	const patch = buildPartialPatch(diff, ranges);
	if (patch === null) return;

	await applyToIndex(toplevel, patch, false);
}

// Unstages the selected lines of a staged change by rebuilding a partial patch
// from the index→HEAD diff and reversing it out of the index. Mirrors
// applyPartialStage. A no-op (returning early) when the selection covers no
// staged change, so the caller can still return the current status.
async function applyPartialUnstage(
	toplevel: string,
	relativePath: string,
	ranges: LineRange[],
	expectedBlobs: string | null,
): Promise<void> {
	const diff = await gitText(toplevel, trackedDiffArgs(relativePath, true));
	checkDiffBlobs(diff, expectedBlobs);
	const patch = buildPartialPatch(diff, ranges, true);
	if (patch === null) return;

	await applyToIndex(toplevel, patch, true);
}

async function handleStageAction(
	roots: RepoRoot[],
	req: Request,
	res: Response,
	action: "stage" | "unstage",
): Promise<void> {
	const repo = await resolveGitRepo(roots, req, res);
	if (!repo) return;

	const filePath = req.body?.path;
	if (typeof filePath !== "string" || filePath.length === 0) {
		res.status(400).json({
			error: { code: "MISSING_PATH", message: "path parameter is required" },
		});
		return;
	}

	// An optional `ranges` field opts either action into line granularity;
	// staging slices the worktree diff, unstaging reverses the index diff.
	let ranges: LineRange[] | null = null;
	if (req.body?.ranges !== undefined) {
		ranges = validateRanges(req.body.ranges);
		if (ranges === null) {
			res.status(400).json({
				error: {
					code: "INVALID_RANGES",
					message: "ranges must be an array of [start, end] line pairs",
				},
			});
			return;
		}
	}

	// Line numbers only mean something against the diff they were read from,
	// and a stale number applies cleanly to whatever line now sits there. So a
	// caller may name that diff by the full blob ids on its `index` line, and
	// the action is refused unless the diff about to be acted on names the same
	// blobs. Staging a file whole may name the file's modification time instead.
	const expectedBlobs: unknown = req.body?.expectedBlobs;
	if (
		expectedBlobs !== undefined &&
		(typeof expectedBlobs !== "string" ||
			!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\.\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(
				expectedBlobs,
			))
	) {
		res.status(400).json({
			error: {
				code: "INVALID_BLOBS",
				message: "expectedBlobs must name two full object ids, as <from>..<to>",
			},
		});
		return;
	}
	const expectedMtimeMs: unknown = req.body?.expectedMtimeMs;
	if (
		action === "stage" &&
		expectedMtimeMs !== undefined &&
		(typeof expectedMtimeMs !== "number" || !Number.isFinite(expectedMtimeMs))
	) {
		res.status(400).json({
			error: {
				code: "INVALID_MTIME",
				message: "expectedMtimeMs must be a number",
			},
		});
		return;
	}
	// An untracked file has no diff against the index, so a caller staging it
	// says the file is untracked, and its line numbers and blob ids then name
	// the file's diff against nothing.
	const untracked: unknown = req.body?.untracked;
	if (
		action === "stage" &&
		untracked !== undefined &&
		typeof untracked !== "boolean"
	) {
		res.status(400).json({
			error: {
				code: "INVALID_UNTRACKED",
				message: "untracked must be a boolean",
			},
		});
		return;
	}
	// A caller that draws the file from the answer asks for its context.
	const contextRequest = validateContextRequest(req.body?.context);
	if (contextRequest === null) {
		res.status(400).json({
			error: {
				code: "INVALID_CONTEXT",
				message: "context must be an object, with head a boolean if given",
			},
		});
		return;
	}

	// git status reports repo-root-relative paths, so validate and run against
	// the repo root even when the server was started from a subdirectory.
	const { toplevel } = repo;
	const resolved = await resolveSafePath(toplevel, filePath);
	if (!resolved) {
		res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
		return;
	}

	const relativePath = path.relative(toplevel, resolved);

	if (
		action === "stage" &&
		ranges === null &&
		typeof expectedMtimeMs === "number"
	) {
		const stat = await fs.stat(resolved).catch(() => null);
		if (stat?.mtimeMs !== expectedMtimeMs) {
			res.status(409).json({
				error: {
					code: "FILE_MODIFIED",
					message: "File changed on disk since it was loaded",
				},
			});
			return;
		}
	}

	const blobs = typeof expectedBlobs === "string" ? expectedBlobs : null;
	// The diff a stage's line numbers and blob ids come from.
	const stageDiff = () =>
		untracked === true
			? untrackedDiff(toplevel, relativePath)
			: gitText(toplevel, trackedDiffArgs(relativePath, false));
	try {
		if (action === "stage") {
			if (ranges !== null) {
				// Line-level staging: an empty selection or one that touches no
				// change stages nothing, falling through to the current status.
				if (ranges.length > 0) {
					await applyPartialStage(
						toplevel,
						await stageDiff(),
						ranges,
						blobs,
						untracked === true,
					);
				}
			} else {
				// A whole-file action is checked and then run by separate commands,
				// so a change landing between the two still goes through. It has no
				// line numbers to misapply, so the window can only let through
				// content the caller never saw, not stage the wrong lines.
				if (blobs !== null) {
					checkDiffBlobs(await stageDiff(), blobs);
				}
				// `git add` stages additions, modifications, and deletions alike.
				await runGit(toplevel, ["add", "--", relativePath]);
			}
		} else {
			if (ranges !== null) {
				// Line-level unstaging: an empty selection or one that touches no
				// staged change unstages nothing, falling through to the current
				// status.
				if (ranges.length > 0) {
					await applyPartialUnstage(toplevel, relativePath, ranges, blobs);
				}
			} else {
				// Checked and then run separately, as staging a whole file is.
				if (blobs !== null) {
					checkDiffBlobs(
						await gitText(toplevel, trackedDiffArgs(relativePath, true)),
						blobs,
					);
				}
				// A plain reset (no explicit HEAD) unstages the path whether or not
				// the repo has any commits yet; `reset HEAD` would fail before the
				// first commit.
				await runGit(toplevel, ["reset", "-q", "--", relativePath]);
			}
		}
	} catch (err) {
		if (err instanceof StaleDiffError) {
			res.status(409).json({
				error: {
					code: "DIFF_CHANGED",
					message: "The diff changed since it was read",
				},
			});
			return;
		}
		if (err instanceof InexactDiffError) {
			res.status(422).json({
				error: {
					code: "DIFF_INEXACT",
					message:
						"Git's diff doesn't describe this file exactly, so it can only be staged whole",
				},
			});
			return;
		}
		if (await answeredRefusedRepo(repo, res)) return;
		const failure = await failureRefusal("GIT_ERROR", err, toplevel, roots);
		res.status(failure.status).json({ error: failure.error });
		return;
	}

	res.json(
		contextRequest.context
			? await readChangeContext(
					roots,
					toplevel,
					relativePath,
					contextRequest.head,
				)
			: { files: buildStatusEntries(await gitStatus(toplevel)) },
	);
}

export function gitRoutes(roots: RepoRoot[]): Router {
	const router = Router();

	// GET /api/git/status?repo=<name>
	router.get("/status", async (req, res) => {
		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		let status: StatusFile[];
		try {
			status = await gitStatus(repo.toplevel);
		} catch (err) {
			if (await answeredRefusedRepo(repo, res)) return;
			throw err;
		}
		res.json({ files: buildStatusEntries(status) });
	});

	// POST /api/git/stage?repo=<name>
	//   body: { path, ranges?, expectedBlobs?, expectedMtimeMs?, untracked?,
	//           context? }
	// Responds 409 DIFF_CHANGED when the diff's index line no longer names
	// expectedBlobs, and FILE_MODIFIED when a whole-file stage finds the file's
	// mtime is no longer expectedMtimeMs. With `untracked`, the diff is the
	// file's diff against nothing, so ranges stage its lines as a new file, and
	// the stage answers 422 DIFF_INEXACT when that diff does not describe the
	// file exactly.
	//
	// A stage or unstage answers with the repo's changes as it leaves them,
	// `files` as /status gives them. One whose body has `context: {}` answers
	// with the file's change context too, so the client can draw both sides
	// of the file without asking again, and with `context: { head: true }`
	// HEAD's copy of the file as well, which no stage or unstage changes:
	//   context.unstagedDiff  what /diff answers, with untracked=true when
	//                         `files` lists the file as untracked
	//   context.stagedDiff    what /diff?staged=true answers
	//   context.index         what /base-content answers: the index's copy
	//   context.head          what /base-content?staged=true answers: HEAD's
	// Each diff is the endpoint's JSON body, and each copy is { content }, its
	// text. A part the endpoint would refuse, such as the copy of a file that
	// has none in HEAD or one over 1 MB, is { status, error }: the status and
	// the error the endpoint answers with. A diff whose git command fails is
	// { status: 500, error } with code GIT_ERROR and git's message. Responds
	// 400 INVALID_CONTEXT when `context` is not such an object.
	router.post("/stage", async (req, res) => {
		await handleStageAction(roots, req, res, "stage");
	});

	// POST /api/git/unstage?repo=<name>
	//   body: { path, ranges?, expectedBlobs?, context? }
	// Responds 409 DIFF_CHANGED when the staged diff's index line no longer
	// names expectedBlobs, and otherwise as a stage does.
	router.post("/unstage", async (req, res) => {
		await handleStageAction(roots, req, res, "unstage");
	});

	// POST /api/git/commit?repo=<name>  body: { message }
	// Commits whatever the index holds. The message goes to git whole, so its
	// first line is the subject and the rest the body, as git reads it.
	// Responds 400 MISSING_MESSAGE for a blank message and NO_STAGED_CHANGES
	// when nothing is staged, and with the new commit's hash on success.
	router.post("/commit", async (req, res) => {
		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		const message: unknown = req.body?.message;
		if (typeof message !== "string" || message.trim() === "") {
			res.status(400).json({
				error: {
					code: "MISSING_MESSAGE",
					message: "A commit message is required",
				},
			});
			return;
		}

		const { toplevel } = repo;
		let before: StatusEntry[];
		try {
			before = buildStatusEntries(await gitStatus(toplevel));
		} catch (err) {
			if (await answeredRefusedRepo(repo, res)) return;
			throw err;
		}
		if (!before.some((entry) => entry.staged)) {
			res.status(400).json({
				error: {
					code: "NO_STAGED_CHANGES",
					message: "There are no staged changes to commit",
				},
			});
			return;
		}

		// The message goes to git on stdin, as a patch does, because a command
		// line has a length limit that a long message can pass. It goes as
		// UTF-8, so the commit is labelled UTF-8 whatever `i18n.commitEncoding`
		// names, since History converts a message from the encoding its commit
		// is labelled with.
		let commit: string;
		try {
			await runGit(
				toplevel,
				["-c", "i18n.commitEncoding=UTF-8", "commit", "-F", "-"],
				{ input: message },
			);
			commit = (await gitText(toplevel, ["rev-parse", "HEAD"])).trim();
		} catch (err) {
			// A locked index or a missing identity reads best in git's own words.
			const failure = await failureRefusal("GIT_ERROR", err, toplevel, roots);
			res.status(failure.status).json({ error: failure.error });
			return;
		}

		res.json({ commit, files: buildStatusEntries(await gitStatus(toplevel)) });
	});

	// GET /api/git/log?repo=<name>&limit=<n>&offset=<n>
	router.get("/log", async (req, res) => {
		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		const limit = Math.min(Math.max(1, Number(req.query.limit) || 25), 100);
		const offset = Math.max(0, Number(req.query.offset) || 0);

		try {
			const commits = await gitLog(repo.toplevel, [
				`--skip=${offset}`,
				`--max-count=${limit}`,
			]);

			res.json({ commits });
		} catch {
			if (await answeredRefusedRepo(repo, res)) return;
			// No commits yet (empty repo)
			res.json({ commits: [] });
		}
	});

	// GET /api/git/commit/:hash?repo=<name>
	router.get("/commit/:hash", async (req, res) => {
		const { hash } = req.params;
		if (!/^[0-9a-f]{7,40}$/.test(hash)) {
			res.status(400).json({
				error: {
					code: "INVALID_HASH",
					message: "Hash must be 7-40 lowercase hex characters",
				},
			});
			return;
		}

		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		try {
			// Get commit metadata
			const [commit] = await gitLog(repo.toplevel, ["-1", hash]);
			if (!commit) {
				res.status(404).json({
					error: { code: "NOT_FOUND", message: "Commit not found" },
				});
				return;
			}

			// Get changed files with stats
			const raw = await gitText(repo.toplevel, [
				"diff-tree",
				"--root",
				"--no-commit-id",
				"-r",
				"--numstat",
				"--diff-filter=ACDMRT",
				hash,
			]);

			const files = raw
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [add, del, ...pathParts] = line.split("\t");
					const filePath = pathParts.join("\t"); // handle renames with tabs
					return {
						path: filePath,
						additions: add === "-" ? 0 : Number(add),
						deletions: del === "-" ? 0 : Number(del),
					};
				});

			// Get file statuses (A/M/D/R)
			const statusRaw = await gitText(repo.toplevel, [
				"diff-tree",
				"--root",
				"--no-commit-id",
				"-r",
				"--name-status",
				"--diff-filter=ACDMRT",
				hash,
			]);

			const statusMap = new Map<string, string>();
			for (const line of statusRaw.trim().split("\n").filter(Boolean)) {
				const [status, ...pathParts] = line.split("\t");
				const filePath = pathParts[pathParts.length - 1]; // for renames, use destination
				statusMap.set(filePath, status.charAt(0));
			}

			const filesWithStatus = files.map((f) => ({
				...f,
				status: statusMap.get(f.path) ?? "M",
			}));

			res.json({ ...commit, files: filesWithStatus });
		} catch {
			if (await answeredRefusedRepo(repo, res)) return;
			res.status(404).json({
				error: { code: "NOT_FOUND", message: "Commit not found" },
			});
		}
	});

	// GET /api/git/commit/:hash/diff?repo=<name>&path=<file>
	router.get("/commit/:hash/diff", async (req, res) => {
		const { hash } = req.params;
		if (!/^[0-9a-f]{7,40}$/.test(hash)) {
			res.status(400).json({
				error: {
					code: "INVALID_HASH",
					message: "Hash must be 7-40 lowercase hex characters",
				},
			});
			return;
		}

		const filePath = req.query.path as string;
		if (!filePath) {
			res.status(400).json({
				error: {
					code: "MISSING_PATH",
					message: "path parameter is required",
				},
			});
			return;
		}

		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		const { toplevel } = repo;
		const resolved = await resolveSafePath(toplevel, filePath);
		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		try {
			const relativePath = path.relative(toplevel, resolved);
			const diff = await gitText(toplevel, commitDiffArgs(hash, relativePath));

			if (diff.length > MAX_DIFF_SIZE) {
				res.json({
					diff: diff.slice(0, MAX_DIFF_SIZE),
					truncated: true,
				});
				return;
			}

			res.json({ diff, truncated: false });
		} catch {
			if (await answeredRefusedRepo(repo, res)) return;
			res.status(404).json({
				error: { code: "NOT_FOUND", message: "Commit or file not found" },
			});
		}
	});

	// GET /api/git/base-content?repo=<name>&path=<file>&staged=<bool>
	// Responds 413 FILE_TOO_LARGE and 415 BINARY_FILE for a copy the editor
	// would not show, as /api/files/content does for the file itself.
	router.get("/base-content", async (req, res) => {
		const filePath = req.query.path as string;
		if (!filePath) {
			res.status(400).json({
				error: {
					code: "MISSING_PATH",
					message: "path parameter is required",
				},
			});
			return;
		}

		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		const { toplevel } = repo;
		const resolved = await resolveSafePath(toplevel, filePath);
		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		// Unstaged edits are compared against the index, matching what `git
		// diff` reports; staged edits are compared against HEAD. A file added
		// but not yet committed has no HEAD version at all.
		const copy = await readCopy(
			toplevel,
			toGitPath(path.relative(toplevel, resolved)),
			req.query.staged === "true",
		);
		if ("error" in copy) {
			// git finds no copy in a repository it refuses, either.
			if (copy.status === 404 && (await answeredRefusedRepo(repo, res))) {
				return;
			}
			res.status(copy.status).json({ error: copy.error });
			return;
		}
		res.type("text/plain").send(copy.content);
	});

	// GET /api/git/diff?repo=<name>&path=<file>&staged=<bool>&untracked=<bool>
	// With `untracked`, an unstaged diff is the file's diff against nothing,
	// since an untracked file has none against the index, and the response
	// says whether it is exact. Responds 404 NOT_FOUND when there is no such
	// file to diff.
	router.get("/diff", async (req, res) => {
		const filePath = req.query.path as string;
		if (!filePath) {
			res.status(400).json({
				error: {
					code: "MISSING_PATH",
					message: "path parameter is required",
				},
			});
			return;
		}

		const repo = await resolveGitRepo(roots, req, res);
		if (!repo) return;

		// git status returns paths relative to the repo root, which may
		// differ from workingDir when the server runs from a subdirectory.
		// Validate and resolve against the repo root so git diff finds
		// the correct file.
		const { toplevel } = repo;
		const resolved = await resolveSafePath(toplevel, filePath);
		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		const staged = req.query.staged === "true";
		// Run the diff from the repo root so path interpretation is
		// consistent with git status output (both repo-root-relative).
		const relativePath = path.relative(toplevel, resolved);
		if (!staged && req.query.untracked === "true") {
			const answer = await readUntrackedDiff(toplevel, relativePath);
			if ("error" in answer) {
				if (await answeredRefusedRepo(repo, res)) return;
				res.status(answer.status).json({ error: answer.error });
				return;
			}
			res.json(answer);
			return;
		}
		let diff: string;
		try {
			diff = await gitText(toplevel, trackedDiffArgs(relativePath, staged));
		} catch (err) {
			if (await answeredRefusedRepo(repo, res)) return;
			throw err;
		}
		res.json(diffAnswer(diff, false));
	});

	// GET /api/git/open?repo=<name>&path=<file>&parts=<list>&untracked=<bool>
	// What a file's sides are drawn from as it opens, read at once and
	// answered together, so that opening a file waits on one request. `parts`
	// names the parts to read, separated by commas, and without it every one
	// is read. Each is what the endpoint that reads it alone answers:
	//   file          what /api/files/content answers, as { content, mtimeMs }:
	//                 the text it sends and the modification time it gives in
	//                 its x-file-mtime-ms header
	//   unstagedDiff  what /diff answers, with untracked=true when `untracked`
	//   stagedDiff    what /diff?staged=true answers
	//   index         what /base-content answers, as { content }: the index's
	//                 copy
	//   head          what /base-content?staged=true answers: HEAD's copy
	// A part its endpoint would refuse, such as a deleted file's text or HEAD's
	// copy of a file added since, is { status, error }: the status and the
	// error the endpoint answers with. A directory outside any repository has
	// its file read all the same, and each git part answers NOT_GIT_REPO.
	// Responds 400 INVALID_PARTS when `parts` names anything else, and refuses
	// a missing or forbidden repo or path as the endpoints do.
	router.get("/open", async (req, res) => {
		const filePath = req.query.path as string;
		if (!filePath) {
			res.status(400).json({
				error: {
					code: "MISSING_PATH",
					message: "path parameter is required",
				},
			});
			return;
		}
		const parts = validateOpenParts(req.query.parts);
		if (parts === null) {
			res.status(400).json({
				error: {
					code: "INVALID_PARTS",
					message: `parts must name some of ${OPEN_PARTS.join(", ")}`,
				},
			});
			return;
		}

		const dir = await resolveRepoDir(roots, req, res);
		if (dir === null) return;
		const resolved = await resolveSafePath(dir, filePath);
		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		const gitParts = [...parts].filter(
			(part): part is OpenGitPart => part !== "file",
		);
		const [file, gitAnswers] = await Promise.all([
			parts.has("file")
				? readTextFile(resolved).then(
						(info): FileAnswer =>
							"error" in info
								? info
								: { content: info.content, mtimeMs: info.stat.mtimeMs },
					)
				: undefined,
			readOpenGitParts(
				roots,
				dir,
				filePath,
				resolved,
				gitParts,
				req.query.untracked === "true",
			),
		]);
		const answer: OpenAnswer = file === undefined ? {} : { file };
		gitParts.forEach((part, at) => {
			answer[part] = gitAnswers[at];
		});
		res.json(answer);
	});

	return router;
}
