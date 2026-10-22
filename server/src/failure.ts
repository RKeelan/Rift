import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RepoRoot } from "./pathUtils.js";
import { GitError } from "./runGit.js";
import type { Refusal } from "./textFile.js";

/**
 * An absolute path that a message to the client gives by a shorter name:
 * `name` for the path itself, and for a path beneath it, `name` and the rest,
 * or with `relative`, the rest alone.
 */
export interface PathName {
	path: string;
	name: string;
	relative?: boolean;
}

// A character of a file name. A path followed by one, or by a full stop and
// one, is only the start of a longer name, and one that follows one, or a
// full stop, is the end of a relative path.
const NAME_CHAR = String.raw`[\p{L}\p{N}_~+-]`;
const SEPARATOR = String.raw`[\\/]`;

function escapeRegExp(text: string): string {
	return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/**
 * Gives each path in a message by its name, wherever the path is a whole
 * name, so `C:\repos\example` is not taken out of `C:\repos\example-2`, and
 * written with either separator or a mix, as Git for Windows prints a path it
 * built on a Windows one. Longer paths go first, so a repository in a root
 * takes its own name rather than the root's. On Windows and macOS, whose file
 * systems ignore case, so does the match.
 */
export function scrubMessage(
	message: string,
	names: readonly PathName[],
	platform: NodeJS.Platform,
): string {
	const flags = platform === "win32" || platform === "darwin" ? "giu" : "gu";
	const longestFirst = [...names].sort((a, b) => b.path.length - a.path.length);
	let text = message;
	for (const known of longestFirst) {
		const parts = known.path.split(/[\\/]+/).filter(Boolean);
		if (parts.length === 0) continue;
		const lead = /^[\\/]/.test(known.path) ? `${SEPARATOR}+` : "";
		const pattern = lead + parts.map(escapeRegExp).join(`${SEPARATOR}+`);
		// The path, then either separators and a name beneath it, or the end of
		// its last name.
		const regex = new RegExp(
			`(?<!${NAME_CHAR}|\\.)${pattern}` +
				`(?:(${SEPARATOR}+)(?=${NAME_CHAR}|\\.)|(?!${NAME_CHAR}|\\.${NAME_CHAR}))`,
			flags,
		);
		text = text.replace(regex, (_match, separator: string | undefined) => {
			if (separator === undefined) return known.name;
			return known.relative ? "" : `${known.name}${separator}`;
		});
	}
	return text;
}

/**
 * The refusal for a request that failed with `err` in the repository at
 * `toplevel`: status 500 with `code`, and what git or the file system said,
 * which is logged whole on the server. The client gets a GitError's output,
 * never its command. A path in the repository becomes relative to it, one in
 * a root starts with the root's label, as repo names do, and the home
 * directory becomes `~`, each matched as given and as its real path.
 */
export async function failureRefusal(
	code: string,
	err: unknown,
	toplevel: string,
	roots: readonly RepoRoot[],
): Promise<Refusal> {
	let message: string;
	if (err instanceof GitError) {
		const command = `git ${err.args.join(" ")} exited with code ${err.exitCode}`;
		const output = err.output ? `: ${err.output}` : "";
		console.error(`${code} in ${toplevel}: ${command}${output}`);
		message = err.output || `Git exited with code ${err.exitCode}`;
	} else {
		console.error(`${code} in ${toplevel}:`, err);
		message = err instanceof Error ? err.message : "Unknown error";
	}
	const given: PathName[] = [
		{ path: toplevel, name: path.basename(toplevel), relative: true },
		...roots.map((root) => ({ path: root.path, name: root.label })),
		{ path: os.homedir(), name: "~" },
	];
	const real = await Promise.all(
		given.map(async (known) => ({
			...known,
			path: await fs.realpath(known.path).catch(() => known.path),
		})),
	);
	return {
		status: 500,
		error: {
			code,
			message: scrubMessage(message, [...given, ...real], process.platform),
		},
	};
}
