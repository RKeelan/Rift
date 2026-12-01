import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { Router } from "express";
import { failureRefusal } from "../failure.js";
import { locateRepo } from "../gitRepo.js";
import {
	isDotGit,
	PATH_FORBIDDEN,
	type RepoRoot,
	resolveRepoInRoots,
	resolveSafePath,
} from "../pathUtils.js";
import { gitText } from "../runGit.js";
import { MAX_FILE_SIZE, readTextFile } from "../textFile.js";
import { readWorkingTreeChange } from "./git.js";

const MAX_ENTRIES = 1000;
const FILE_MTIME_HEADER = "x-file-mtime-ms";

interface DirEntry {
	name: string;
	type: "file" | "directory";
	size: number;
}

// A line of `git check-ignore --verbose --non-matching`: the ignore file,
// line number and pattern that matched the path, all empty when none did,
// then a tab and the path.
/**
 * The paths, of those given, that the repo's ignore rules leave out, or null
 * when the directory is not in a repository, where check-ignore fails.
 *
 * The paths go to git on its standard input, since a large directory's would
 * pass Windows' limit on the length of a command line. `--verbose
 * --non-matching -z` has git print four NUL-terminated fields for every path,
 * ignored or not: the ignore file, the line, the pattern that matched, empty
 * when none did, and the path. A negated pattern, starting with "!", keeps its
 * path. check-ignore exits 1 when it ignores none of the paths, which is no
 * failure.
 */
async function getIgnoredPaths(
	workingDir: string,
	entries: string[],
): Promise<Set<string> | null> {
	if (entries.length === 0) return new Set();

	let output: string;
	try {
		output = await gitText(
			workingDir,
			["check-ignore", "--verbose", "--non-matching", "--stdin", "-z"],
			{
				input: entries.map((entry) => `${entry}\0`).join(""),
				accept: ({ exitCode }) => exitCode === 1,
			},
		);
	} catch {
		return null;
	}

	const ignored = new Set<string>();
	const fields = output.split("\0");
	for (let i = 0; i + 3 < fields.length; i += 4) {
		const pattern = fields[i + 2];
		const raw = fields[i + 3];
		if (pattern === "" || pattern.startsWith("!")) continue;
		// Normalise to forward slashes so Windows backslashes match
		const entry = raw.replaceAll("\\", "/");
		// git may return paths with or without trailing slash;
		// add both forms so the filter matches regardless
		ignored.add(entry);
		if (entry.endsWith("/")) {
			ignored.add(entry.slice(0, -1));
		} else {
			ignored.add(`${entry}/`);
		}
	}
	return ignored;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

async function startsWithBom(filePath: string): Promise<boolean> {
	const handle = await fs.open(filePath, "r");
	try {
		const buffer = Buffer.alloc(UTF8_BOM.length);
		const { bytesRead } = await handle.read(buffer, 0, UTF8_BOM.length, 0);
		return bytesRead === UTF8_BOM.length && buffer.equals(UTF8_BOM);
	} finally {
		await handle.close();
	}
}

type WorkingTreeChange = Awaited<ReturnType<typeof readWorkingTreeChange>>;

// How long a save waits for git to read the file's context. The file is
// written by then, and a client waiting on a slow or stuck git would go on
// showing the save as unfinished, so past this the save answers without the
// context, and the reads' results are dropped when they come.
export const SAVE_CONTEXT_TIMEOUT_MS = 1000;

/**
 * What a save that asks for the file's context answers with beside the
 * file's new modification time: the repository's changes as the save leaves
 * them, and the working tree's diff, which is all of the file's context that
 * a save changes, the diff against nothing read alongside the status when
 * the caller expects the file to be untracked. A file outside any
 * repository has neither. Nor does a save whose status git cannot read, or
 * cannot read within SAVE_CONTEXT_TIMEOUT_MS, since the file is written all
 * the same; the client then reads them as it would after a save that did
 * not ask.
 */
async function readSaveContext(
	roots: RepoRoot[],
	workingDir: string,
	resolved: string,
	expectUntracked: boolean,
): Promise<{
	files: WorkingTreeChange["files"];
	context: { unstagedDiff: WorkingTreeChange["unstagedDiff"] };
} | null> {
	const read = async () => {
		const repo = await locateRepo(workingDir);
		if (!repo) return null;
		const { files, unstagedDiff } = await readWorkingTreeChange(
			roots,
			repo.toplevel,
			path.relative(repo.toplevel, resolved),
			expectUntracked,
		);
		return { files, context: { unstagedDiff } };
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), SAVE_CONTEXT_TIMEOUT_MS);
	});
	try {
		return await Promise.race([read().catch(() => null), late]);
	} finally {
		clearTimeout(timer);
	}
}

async function requireRepo(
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

export function fileRoutes(roots: RepoRoot[]): Router {
	const router = Router();

	// GET /api/files?repo=<name>&path=<dir>
	router.get("/", async (req, res) => {
		const workingDir = await requireRepo(roots, req, res);
		if (!workingDir) return;

		const requestedPath = (req.query.path as string) || ".";
		const resolved = await resolveSafePath(workingDir, requestedPath);

		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		try {
			const stat = await fs.stat(resolved);
			if (!stat.isDirectory()) {
				res.status(400).json({
					error: {
						code: "NOT_A_DIRECTORY",
						message: "The specified path is not a directory",
					},
				});
				return;
			}

			const dirents = await fs.readdir(resolved, { withFileTypes: true });

			// Filter to only files and directories, build entries
			let entries: DirEntry[] = [];
			const relativePaths: string[] = [];

			for (const dirent of dirents) {
				if (!dirent.isFile() && !dirent.isDirectory()) continue;
				// A .git cannot be opened, so it is never listed
				if (isDotGit(dirent.name)) continue;

				const entryType = dirent.isDirectory() ? "directory" : "file";
				const entryPath = path.join(resolved, dirent.name);

				// Build relative path from working dir for gitignore check
				// Normalise to forward slashes so git check-ignore matches on Windows
				const relPath = path
					.relative(workingDir, entryPath)
					.replaceAll("\\", "/");

				let size = 0;
				if (dirent.isFile()) {
					try {
						const fileStat = await fs.stat(entryPath);
						size = fileStat.size;
					} catch {
						// Skip files we can't stat
						continue;
					}
				}

				// An entry and its path are added together, since the ignore
				// filter matches them by position
				entries.push({ name: dirent.name, type: entryType, size });
				relativePaths.push(entryType === "directory" ? `${relPath}/` : relPath);
			}

			// In a git repo, leave out what it ignores
			const ignored = await getIgnoredPaths(workingDir, relativePaths);
			if (ignored) {
				entries = entries.filter((_, i) => !ignored.has(relativePaths[i]));
			}

			// Sort: directories first, then alphabetically
			entries.sort((a, b) => {
				if (a.type !== b.type) {
					return a.type === "directory" ? -1 : 1;
				}
				return a.name.localeCompare(b.name);
			});

			// Truncate if needed
			const truncated = entries.length > MAX_ENTRIES;
			if (truncated) {
				entries = entries.slice(0, MAX_ENTRIES);
			}

			res.json({ entries, truncated });
		} catch (err) {
			if (
				err instanceof Error &&
				"code" in err &&
				(err as NodeJS.ErrnoException).code === "ENOENT"
			) {
				res.status(404).json({
					error: { code: "NOT_FOUND", message: "Directory not found" },
				});
				return;
			}
			throw err;
		}
	});

	// GET /api/files/content?repo=<name>&path=<file>
	router.get("/content", async (req, res) => {
		const workingDir = await requireRepo(roots, req, res);
		if (!workingDir) return;

		const requestedPath = req.query.path as string;
		if (!requestedPath) {
			res.status(400).json({
				error: { code: "MISSING_PATH", message: "path parameter is required" },
			});
			return;
		}

		const resolved = await resolveSafePath(workingDir, requestedPath);

		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		const fileInfo = await readTextFile(resolved);
		if ("error" in fileInfo) {
			res.status(fileInfo.status).json({ error: fileInfo.error });
			return;
		}

		res.setHeader(FILE_MTIME_HEADER, String(fileInfo.stat.mtimeMs));
		res.type("text/plain").send(fileInfo.content);
	});

	// PUT /api/files/content?repo=<name>&path=<file>
	//   body: { content, expectedMtimeMs, context? }
	// Responds 409 FILE_MODIFIED, writing nothing, when the file's mtime is no
	// longer expectedMtimeMs, and otherwise with the written file's new mtime,
	// `mtimeMs`. One whose body has `context: {}` answers, for a file in a git
	// repository, with the repo's changes as the save leaves them, `files` as
	// /api/git/status gives them, and the part of the file's change context a
	// save changes, as a stage's context gives it:
	//   context.unstagedDiff  what /api/git/diff answers, with untracked=true
	//                         when `files` lists the file as untracked
	// A diff whose git command fails is { status: 500, error } with code
	// GIT_ERROR and git's message. `context: { untracked: true }` says the
	// caller expects the file to be untracked, so its diff against nothing is
	// read alongside the status rather than after it. A save outside a
	// repository, or one whose status git cannot read within a second, answers
	// with mtimeMs alone, as one without `context` does. Responds 400
	// INVALID_CONTEXT when `context` is not an object, with untracked a
	// boolean if given, and 500 WRITE_FAILED, with the file system's reason,
	// when the file cannot be written.
	router.put("/content", async (req, res) => {
		const workingDir = await requireRepo(roots, req, res);
		if (!workingDir) return;

		const requestedPath = req.query.path as string;
		if (!requestedPath) {
			res.status(400).json({
				error: { code: "MISSING_PATH", message: "path parameter is required" },
			});
			return;
		}

		const { content, expectedMtimeMs, context } = req.body ?? {};
		if (typeof content !== "string") {
			res.status(400).json({
				error: {
					code: "INVALID_CONTENT",
					message: "content must be a string",
				},
			});
			return;
		}

		if (
			typeof expectedMtimeMs !== "number" ||
			!Number.isFinite(expectedMtimeMs)
		) {
			res.status(400).json({
				error: {
					code: "INVALID_MTIME",
					message: "expectedMtimeMs must be a number",
				},
			});
			return;
		}

		// A caller that draws the file's changes from the answer asks for its
		// context.
		if (
			context !== undefined &&
			(typeof context !== "object" ||
				context === null ||
				Array.isArray(context) ||
				!["undefined", "boolean"].includes(typeof context.untracked))
		) {
			res.status(400).json({
				error: {
					code: "INVALID_CONTEXT",
					message:
						"context must be an object, with untracked a boolean if given",
				},
			});
			return;
		}

		if (Buffer.byteLength(content, "utf-8") > MAX_FILE_SIZE) {
			res.status(413).json({
				error: {
					code: "FILE_TOO_LARGE",
					message: `File exceeds maximum size of ${MAX_FILE_SIZE / (1024 * 1024)} MB`,
				},
			});
			return;
		}

		const resolved = await resolveSafePath(workingDir, requestedPath);

		if (!resolved) {
			res.status(PATH_FORBIDDEN.status).json({ error: PATH_FORBIDDEN.error });
			return;
		}

		const fileInfo = await readTextFile(resolved);
		if ("error" in fileInfo) {
			res.status(fileInfo.status).json({ error: fileInfo.error });
			return;
		}

		if (fileInfo.stat.mtimeMs !== expectedMtimeMs) {
			res.status(409).json({
				error: {
					code: "FILE_MODIFIED",
					message: "File changed on disk since it was loaded",
				},
			});
			return;
		}

		// The client's fetch() strips a leading BOM, so restore it when the
		// file on disk had one.
		const toWrite =
			!content.startsWith("\uFEFF") && (await startsWithBom(resolved))
				? `\uFEFF${content}`
				: content;

		try {
			await fs.writeFile(resolved, toWrite, "utf-8");
		} catch (err) {
			// A read-only file, or one that another program holds open while
			// letting others read it but not write to it, reads best in the file
			// system's words.
			const failure = await failureRefusal(
				"WRITE_FAILED",
				err,
				workingDir,
				roots,
			);
			res.status(failure.status).json({ error: failure.error });
			return;
		}
		const [updatedStat, saveContext] = await Promise.all([
			fs.stat(resolved),
			context === undefined
				? null
				: readSaveContext(
						roots,
						workingDir,
						resolved,
						context.untracked === true,
					),
		]);
		res.json({ mtimeMs: updatedStat.mtimeMs, ...saveContext });
	});

	return router;
}
