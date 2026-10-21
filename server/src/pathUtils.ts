import fs from "node:fs/promises";
import path from "node:path";

// Returns realpath(p), or, when p does not yet exist, realpath of its deepest
// existing ancestor with the rest of p appended. Used so callers can validate
// symlink-resolved containment for paths that may not exist (e.g. files about
// to be written).
async function realpathOfNearest(p: string): Promise<string | null> {
	let current = p;
	while (true) {
		try {
			const real = await fs.realpath(current);
			return current === p ? real : path.join(real, path.relative(current, p));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = path.dirname(current);
			if (parent === current) return null;
			current = parent;
		}
	}
}

// True when `candidate` is `dir` or lies beneath it. Filesystem roots (`/`,
// `C:\`) already end in a separator, so one is only appended when missing.
function isWithin(dir: string, candidate: string): boolean {
	const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
	return candidate === dir || candidate.startsWith(prefix);
}

/**
 * Whether a file name opens git's own `.git`. Windows and macOS match names
 * case-insensitively, and Windows also drops trailing dots and spaces and
 * reads what follows a colon as a stream, so `.GIT`, `.git.` and
 * `.git::$INDEX_ALLOCATION` all open `.git` there.
 */
export function isDotGit(name: string): boolean {
	let base = name;
	if (process.platform === "win32") {
		base = base.replace(/:.*$/s, "").replace(/[. ]+$/, "");
	}
	if (process.platform === "win32" || process.platform === "darwin") {
		base = base.toLowerCase();
	}
	return base === ".git";
}

/** What an endpoint answers with for a path resolveSafePath refuses. */
export const PATH_FORBIDDEN = {
	status: 403,
	error: {
		code: "PATH_FORBIDDEN",
		message: "Path is outside the working directory or inside .git",
	},
};

/**
 * Resolves a user-supplied path against the working directory and rejects
 * any result that escapes it (e.g. `../`, absolute paths, or symlinks that
 * point outside the working directory), or that lies inside a `.git`.
 *
 * Returns the resolved absolute path, or `null` if the path is forbidden.
 */
export async function resolveSafePath(
	workingDir: string,
	requestedPath: string,
): Promise<string | null> {
	const normalizedDir = path.resolve(workingDir);
	const resolved = path.resolve(normalizedDir, requestedPath);
	if (!isWithin(normalizedDir, resolved)) return null;

	const realDir = await realpathOfNearest(normalizedDir);
	const realResolved = await realpathOfNearest(resolved);
	if (!realDir || !realResolved) return null;
	if (!isWithin(realDir, realResolved)) return null;

	// git runs commands its own files name, such as hooks and the drivers in
	// its config, so no path may reach into a `.git`: the repository's, a
	// nested repository's, or the `.git` file of a worktree, which says where
	// its repository is. The real path shows every spelling that opens one,
	// such as `.GIT` or `GIT~1`, and every symbolic link into one. A hard link
	// into one has no reparse point to resolve, so this cannot see it. The
	// whole path is checked, so a working directory inside a `.git` is refused
	// too, as is one beneath a directory named `.git`, where no root belongs.
	if (realResolved.split(path.sep).some(isDotGit)) return null;

	return resolved;
}

export type RepoResult =
	| { ok: true; path: string }
	| { ok: false; reason: "forbidden" | "not_found" };

export interface RepoRoot {
	label: string;
	path: string;
}

/**
 * Whether a directory, or a symlink to one, holds a `.git` of its own: a
 * directory in a normal repository, or a file in a linked worktree or a
 * submodule. The repo list keeps the immediate children of a root that pass,
 * and a repo name resolves only to one of them, so Rift serves exactly the
 * repositories it lists.
 */
export async function isRepoDir(dir: string): Promise<boolean> {
	try {
		if (!(await fs.stat(dir)).isDirectory()) return false;
		await fs.stat(path.join(dir, ".git"));
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolves a root-qualified repo name (`Notes/Journal`) by splitting the
 * leading root label off and validating the remainder against that root only.
 * Containment is enforced by `resolveRepo`, so a name can never reach across
 * roots or escape the one it names.
 */
export async function resolveRepoInRoots(
	roots: RepoRoot[],
	repoName: string,
): Promise<RepoResult> {
	if (!repoName || path.isAbsolute(repoName) || repoName.includes("..")) {
		return { ok: false, reason: "forbidden" };
	}

	const separator = repoName.search(/[\\/]/);
	if (separator === -1) return { ok: false, reason: "not_found" };

	const label = repoName.slice(0, separator);
	const relative = repoName.slice(separator + 1);
	if (!relative) return { ok: false, reason: "not_found" };

	const root = roots.find((candidate) => candidate.label === label);
	if (!root) return { ok: false, reason: "not_found" };

	return resolveRepo(root.path, relative);
}

/**
 * Resolves a repo name against `reposRoot`. The name has to be a single
 * segment naming one of the root's immediate children that `isRepoDir`
 * accepts. Anything else under the root, such as a folder with no `.git` or a
 * path into a repository, is not found, so a root can hold more than
 * checkouts without exposing them. Absolute paths, `..` segments, and names
 * that resolve outside the root are forbidden.
 */
export async function resolveRepo(
	reposRoot: string,
	repoName: string,
): Promise<RepoResult> {
	if (!repoName || path.isAbsolute(repoName) || repoName.includes("..")) {
		return { ok: false, reason: "forbidden" };
	}
	const normalizedRoot = path.resolve(reposRoot);
	const resolved = path.resolve(normalizedRoot, repoName);
	if (!isWithin(normalizedRoot, resolved)) {
		return { ok: false, reason: "forbidden" };
	}
	// One segment naming a child, not the root itself (`.`)
	if (/[\\/]/.test(repoName) || resolved === normalizedRoot) {
		return { ok: false, reason: "not_found" };
	}
	if (!(await isRepoDir(resolved))) return { ok: false, reason: "not_found" };
	return { ok: true, path: resolved };
}
