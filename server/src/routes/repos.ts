import fs from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import { isRepoDir, type RepoRoot } from "../pathUtils.js";

// A root's repos are its immediate children that are repo directories, the
// only names a request can resolve. Staying at depth 1 keeps the scan off
// large non-repo trees, such as photo or archive folders, that may sit
// alongside them.
async function scanForRepos(root: string): Promise<string[]> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await fs.readdir(root, { withFileTypes: true });
	} catch (err) {
		console.warn(`repos: skipping unreadable directory: ${root}`, err);
		return [];
	}

	const repos: string[] = [];

	for (const entry of entries) {
		// A symlink is followed, and kept if it points to a repo directory
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		if (await isRepoDir(path.join(root, entry.name))) repos.push(entry.name);
	}

	return repos;
}

// `sessionLabel` is the label template of the button that starts a session in
// a repo, or null when the client should not offer one: no session command is
// set, or writes are refused.
export function repoRoutes(
	roots: RepoRoot[],
	sessionLabel: string | null = null,
): Router {
	const router = Router();

	// GET /api/repos
	router.get("/", async (_req, res) => {
		const perRoot = await Promise.all(
			roots.map(async (root) => {
				const found = await scanForRepos(root.path);
				// Qualify with the root label so names are unique across roots
				return found.map((name) => ({
					name: `${root.label}/${name}`,
					path: path.join(root.path, name),
				}));
			}),
		);

		const repos = perRoot.flat();
		repos.sort((a, b) => a.name.localeCompare(b.name));
		res.json({
			repos,
			canStartSessions: sessionLabel !== null,
			...(sessionLabel !== null && { sessionLabel }),
		});
	});

	return router;
}
