import { execFile } from "node:child_process";
import path from "node:path";
import { Router } from "express";
import { DEFAULT_SESSION_LABEL, fillSessionLabel } from "shared";
import { failureRefusal } from "../failure.js";
import { type RepoRoot, resolveRepoInRoots } from "../pathUtils.js";

// How long a launcher may take before the request fails. A launcher should
// start the session and exit, not wait for the session to end.
const LAUNCH_TIMEOUT_MS = 30_000;

/** The placeholder in a session command that stands for the repo's path. */
export const PATH_PLACEHOLDER = "{path}";

/** The placeholder in a session command that stands for the session's label. */
export const LABEL_PLACEHOLDER = "{label}";

/**
 * Reads `RIFT_SESSION_LABEL`: the label of the button that starts a session,
 * in which `{name}` stands for the repo's folder name. Unset or blank, it is
 * the default label.
 */
export function parseSessionLabel(value: string | undefined): string {
	const label = value?.trim();
	return label ? label : DEFAULT_SESSION_LABEL;
}

/**
 * Reads `RIFT_SESSION_COMMAND`: a JSON array of strings, the program and its
 * arguments, run without a shell. Every `{path}` in an argument is replaced by
 * the repository's path, and every `{label}` by the session's label. Unset or empty, starting sessions is turned off. A
 * value that is not such an array is refused rather than guessed at.
 */
export function parseSessionCommand(
	value: string | undefined,
): string[] | null {
	if (value === undefined || value.trim() === "") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error(
			"RIFT_SESSION_COMMAND is not JSON. Give it as an array of strings, such as " +
				'["launcher", "{path}"].',
		);
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length === 0 ||
		!parsed.every((part) => typeof part === "string" && part.length > 0)
	) {
		throw new Error(
			"RIFT_SESSION_COMMAND must be a non-empty array of non-empty strings, " +
				'such as ["launcher", "{path}"].',
		);
	}
	return parsed;
}

function runLauncher(
	command: string[],
	repoPath: string,
	label: string,
): Promise<void> {
	const [program, ...args] = command.map((part) =>
		part
			.replaceAll(PATH_PLACEHOLDER, repoPath)
			.replaceAll(LABEL_PLACEHOLDER, label),
	);
	return new Promise((resolve, reject) => {
		execFile(
			program,
			args,
			{ timeout: LAUNCH_TIMEOUT_MS, windowsHide: true },
			(err, _stdout, stderr) => {
				if (!err) {
					resolve();
					return;
				}
				const said = stderr.trim();
				reject(new Error(said || err.message));
			},
		);
	});
}

export function sessionRoutes(
	roots: RepoRoot[],
	command: string[] | null,
	labelTemplate: string = DEFAULT_SESSION_LABEL,
): Router {
	const router = Router();

	// POST /api/sessions { repo } runs the configured launcher in the repo.
	router.post("/", async (req, res) => {
		if (!command) {
			res.status(404).json({
				error: {
					code: "SESSIONS_OFF",
					message: "Starting sessions is turned off",
				},
			});
			return;
		}
		const repoName = req.body?.repo;
		if (typeof repoName !== "string") {
			res.status(400).json({
				error: { code: "BAD_REQUEST", message: "Missing repo" },
			});
			return;
		}
		const result = await resolveRepoInRoots(roots, repoName);
		if (!result.ok) {
			const forbidden = result.reason === "forbidden";
			res.status(forbidden ? 403 : 404).json({
				error: {
					code: forbidden ? "REPO_FORBIDDEN" : "NOT_FOUND",
					message: forbidden ? "Invalid repo name" : "Repository not found",
				},
			});
			return;
		}
		try {
			const label = fillSessionLabel(labelTemplate, path.basename(result.path));
			await runLauncher(command, result.path, label);
		} catch (err) {
			const refusal = await failureRefusal(
				"SESSION_FAILED",
				err,
				result.path,
				roots,
			);
			res.status(refusal.status).json({ error: refusal.error });
			return;
		}
		res.json({ started: true });
	});

	return router;
}
