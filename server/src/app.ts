import os from "node:os";
import path from "node:path";
import express from "express";
import { DEFAULT_SESSION_LABEL, SECURITY_HEADERS } from "shared";
import {
	crossOriginGate,
	identityGate,
	parseAllowedHosts,
	parseAllowedLogins,
	parseAllowWrites,
	writeGate,
} from "./access.js";
import { inWorkTree } from "./gitRepo.js";
import { type RepoRoot, resolveRepoInRoots } from "./pathUtils.js";
import { fileRoutes } from "./routes/files.js";
import { gitRoutes } from "./routes/git.js";
import { repoRoutes } from "./routes/repos.js";
import {
	parseSessionCommand,
	parseSessionLabel,
	sessionRoutes,
} from "./routes/sessions.js";
import { countGitTime, type GitTime } from "./runGit.js";
import { MAX_FILE_SIZE } from "./textFile.js";

export interface AppConfig {
	port: number;
	roots: RepoRoot[];
	// Tailscale logins, lower-cased, that may reach Rift through a proxy. Empty
	// means no proxied request is allowed.
	allowedLogins: string[];
	// Host names, lower-cased, that a request may name in `Host` besides a
	// loopback host. Left out or empty, only loopback hosts are allowed, so no
	// proxied request is.
	allowedHosts?: string[];
	// Whether requests that change the filesystem or a repo are allowed.
	allowWrites: boolean;
	// The program and arguments that start a session in a repo, with `{path}`
	// standing for the repo's path. Left out or null, starting sessions is off.
	sessionCommand?: string[] | null;
	// The label of the button that starts a session, with `{name}` standing for
	// the repo's folder name. Left out, it is the default label.
	sessionLabel?: string;
}

function looksLikeWindowsPath(input: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(input) || input.includes("\\");
}

const COMMON_SOURCE_DIR_NAMES = new Set(["src", "source", "repos"]);

export function inferReposRoot(cwd: string, homeDir: string): string | null {
	const pathImpl =
		looksLikeWindowsPath(cwd) || looksLikeWindowsPath(homeDir)
			? path.win32
			: path.posix;
	const resolvedHome = pathImpl.resolve(homeDir);
	const resolvedCwd = pathImpl.resolve(cwd);
	const relativeToHome = pathImpl.relative(resolvedHome, resolvedCwd);

	if (
		relativeToHome &&
		relativeToHome !== "." &&
		!relativeToHome.startsWith("..") &&
		!pathImpl.isAbsolute(relativeToHome)
	) {
		const segments = relativeToHome
			.split(pathImpl.sep)
			.filter((segment) => segment.length > 0);
		const sourceRootSegments: string[] = [];

		for (const segment of segments) {
			sourceRootSegments.push(segment);
			if (COMMON_SOURCE_DIR_NAMES.has(segment.toLowerCase())) {
				return pathImpl.join(resolvedHome, ...sourceRootSegments);
			}
		}
	}

	return null;
}

/** A root to label: its path, or its path and the label it was given. */
export type RootEntry = string | RepoRoot;

/**
 * Labels each root, which is what repo names are qualified with
 * (`Notes/Journal`). A root given a label keeps it. Every other root is named
 * after its final path segment, and one whose label collides with another
 * root's grows leftward one segment at a time until the labels are distinct. A
 * filesystem root has no final segment, so a drive root is named after its
 * letter (`O`) and the POSIX root is named `root`. Two roots given the same
 * label are refused.
 */
export function labelRoots(entries: RootEntry[]): RepoRoot[] {
	const rootPaths = entries.map((entry) =>
		typeof entry === "string" ? entry : entry.path,
	);
	const given = entries.map((entry) =>
		typeof entry === "string" ? null : entry.label,
	);
	const givenLabels = new Set<string>();
	for (const label of given) {
		if (label === null) continue;
		if (givenLabels.has(label)) {
			throw new Error(
				`REPOS_ROOT gives the label "${label}" to more than one root. ` +
					"Give each root a different label.",
			);
		}
		givenLabels.add(label);
	}

	const segmentsFor = rootPaths.map((rootPath) => {
		const segments = path
			.resolve(rootPath)
			.split(/[\\/]+/)
			.filter(Boolean)
			.map((segment) => segment.replace(/^([A-Za-z]):$/, "$1"));
		return segments.length > 0 ? segments : ["root"];
	});
	const depths = rootPaths.map(() => 1);

	const labelAt = (index: number): string => {
		const label = given[index];
		if (label !== null) return label;
		const segments = segmentsFor[index];
		return segments
			.slice(Math.max(0, segments.length - depths[index]))
			.join("-");
	};

	// Grow colliding labels until they separate or run out of segments. A given
	// label never grows, so a collision with one grows only the other roots.
	for (let pass = 0; pass < 16; pass++) {
		const counts = new Map<string, number[]>();
		rootPaths.forEach((_, index) => {
			const label = labelAt(index);
			const group = counts.get(label);
			if (group) group.push(index);
			else counts.set(label, [index]);
		});

		const collisions = [...counts.values()].filter((group) => group.length > 1);
		if (collisions.length === 0) break;

		let grew = false;
		for (const group of collisions) {
			for (const index of group) {
				if (
					given[index] === null &&
					depths[index] < segmentsFor[index].length
				) {
					depths[index] += 1;
					grew = true;
				}
			}
		}
		if (!grew) break;
	}

	const used = new Set(givenLabels);
	return rootPaths.map((rootPath, index) => {
		let label = labelAt(index);
		// Identical paths (or exhausted segments) still need distinct labels.
		if (given[index] === null && used.has(label)) {
			let suffix = 2;
			while (used.has(`${label}-${suffix}`)) suffix++;
			label = `${label}-${suffix}`;
		}
		used.add(label);
		return { label, path: path.resolve(rootPath) };
	});
}

/**
 * Reads one `REPOS_ROOT` entry. It is `Label=path` when the text before its
 * first `=` contains no path separator or colon, so absolute paths such as
 * `C:\a=b` and `/a=b` are read as paths. An empty label or path is refused
 * rather than guessed at, as is a label containing `..`, since no repo name
 * qualified with it would resolve.
 */
function parseRootEntry(entry: string): RootEntry {
	const equals = entry.indexOf("=");
	if (equals === -1) return entry;
	const label = entry.slice(0, equals).trim();
	if (/[\\/:]/.test(label)) return entry;
	const rootPath = entry.slice(equals + 1).trim();

	if (!label) {
		throw new Error(`REPOS_ROOT entry "${entry}" has no label before its "=".`);
	}
	if (!rootPath) {
		throw new Error(`REPOS_ROOT entry "${entry}" has no path after its "=".`);
	}
	if (label.includes("..")) {
		throw new Error(
			`REPOS_ROOT label "${label}" contains "..", which Rift refuses in repo names.`,
		);
	}
	return { label, path: rootPath };
}

export function parseReposRoot(
	value: string,
	delimiter = path.delimiter,
): RootEntry[] {
	return value
		.split(delimiter)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map(parseRootEntry);
}

export function getConfig(): AppConfig {
	const homeDir = os.homedir();
	const configured = process.env.REPOS_ROOT
		? parseReposRoot(process.env.REPOS_ROOT)
		: [];
	const entries = configured.length
		? configured
		: [inferReposRoot(process.cwd(), homeDir)].filter(
				(root): root is string => root !== null,
			);

	if (entries.length === 0) {
		throw new Error(
			"REPOS_ROOT could not be inferred from the current working directory. " +
				"Set REPOS_ROOT to the directory that holds your repositories.",
		);
	}

	return {
		port: Number(process.env.PORT) || 13000,
		roots: labelRoots(entries),
		allowedLogins: parseAllowedLogins(process.env.RIFT_ALLOWED_LOGINS),
		allowedHosts: parseAllowedHosts(process.env.RIFT_ALLOWED_HOSTS),
		allowWrites: parseAllowWrites(process.env.RIFT_ALLOW_WRITES),
		sessionCommand: parseSessionCommand(process.env.RIFT_SESSION_COMMAND),
		sessionLabel: parseSessionLabel(process.env.RIFT_SESSION_LABEL),
	};
}

// Sets the security headers as a response's headers are written rather than
// when the request arrives, because Express's own 404 and express.static's
// directory redirects replace Content-Security-Policy with one of their own.
// It runs before the gates so a refused request carries them too.
function securityHeaders(
	_req: express.Request,
	res: express.Response,
	next: express.NextFunction,
) {
	const writeHead = res.writeHead as (...args: unknown[]) => express.Response;
	res.writeHead = ((...args: unknown[]) => {
		if (!res.headersSent) res.set(SECURITY_HEADERS);
		return writeHead.apply(res, args);
	}) as typeof res.writeHead;
	next();
}

// Adds `Server-Timing: app;dur=<ms>` to every /api response, giving the time
// from the request's arrival to the moment its headers are written. A request
// that ran git adds `git;dur=<ms>;desc="<n> processes"`, the time its git
// processes took, summed. It runs before the gates so a refused request
// carries it too, and the browser's DevTools and the speed script read it to
// split a request's time into the server's and everything else.
function serverTiming(
	req: express.Request,
	res: express.Response,
	next: express.NextFunction,
) {
	if (!req.path.startsWith("/api/")) {
		next();
		return;
	}
	const start = performance.now();
	const git: GitTime = { ms: 0, processes: 0 };
	const writeHead = res.writeHead as (...args: unknown[]) => express.Response;
	res.writeHead = ((...args: unknown[]) => {
		if (!res.headersSent && !res.hasHeader("Server-Timing")) {
			const metrics = [`app;dur=${(performance.now() - start).toFixed(1)}`];
			if (git.processes > 0) {
				const processes = `${git.processes} ${git.processes === 1 ? "process" : "processes"}`;
				metrics.push(`git;dur=${git.ms.toFixed(1)};desc="${processes}"`);
			}
			res.setHeader("Server-Timing", metrics.join(", "));
		}
		return writeHead.apply(res, args);
	}) as typeof res.writeHead;
	countGitTime(git, next);
}

// The largest request body the server reads. A save's body holds the file's
// text as a JSON string, which writes a quote, a backslash, a tab or a line
// break as two bytes, and a control character with no short form as six.
// The limit has room for text of MAX_FILE_SIZE made of nothing else, so it
// never refuses text that the save's own check of its size would accept.
const MAX_BODY_SIZE = 6 * MAX_FILE_SIZE + 64 * 1024;

export function createApp(config: AppConfig): express.Express {
	const app = express();
	const router = express.Router();

	app.disable("x-powered-by");
	app.use(securityHeaders);
	app.use(serverTiming);

	// The gates cover the whole app, static files included, and run before any
	// body is parsed.
	app.use(identityGate(config.allowedLogins, config.allowedHosts ?? []));
	app.use(crossOriginGate());
	app.use(writeGate(config.allowWrites));

	router.use(express.json({ limit: MAX_BODY_SIZE }));

	router.get("/api/health", async (req, res) => {
		const repoName = req.query.repo as string | undefined;
		if (!repoName) {
			res.json({ status: "ok", writesAllowed: config.allowWrites });
			return;
		}
		const result = await resolveRepoInRoots(config.roots, repoName);
		if (!result.ok) {
			const status = result.reason === "forbidden" ? 403 : 404;
			const code =
				result.reason === "forbidden" ? "REPO_FORBIDDEN" : "NOT_FOUND";
			const message =
				result.reason === "forbidden"
					? "Invalid repo name"
					: "Repository not found";
			res.status(status).json({ error: { code, message } });
			return;
		}
		let gitRepo = false;
		try {
			gitRepo = await inWorkTree(result.path);
		} catch {
			// Not a git repo
		}
		res.json({ status: "ok", gitRepo, writesAllowed: config.allowWrites });
	});

	router.use("/api/files", fileRoutes(config.roots));
	router.use("/api/git", gitRoutes(config.roots));
	const sessionCommand = config.sessionCommand ?? null;
	const sessionLabel = config.sessionLabel ?? DEFAULT_SESSION_LABEL;
	router.use(
		"/api/repos",
		repoRoutes(
			config.roots,
			sessionCommand !== null && config.allowWrites ? sessionLabel : null,
		),
	);
	router.use(
		"/api/sessions",
		sessionRoutes(config.roots, sessionCommand, sessionLabel),
	);

	// Production: serve static files from client/dist
	const clientDist = path.resolve(
		import.meta.dirname,
		"..",
		"..",
		"client",
		"dist",
	);
	router.use(express.static(clientDist));

	// 404 handler for unmatched API routes
	router.all("/api/*path", (_req, res) => {
		res.status(404).json({
			error: { code: "NOT_FOUND", message: "Endpoint not found" },
		});
	});

	// A missing build asset must not fall through to index.html: a stale page
	// asking for a removed chunk would get HTML where it expects a module.
	router.all("/assets/*path", (_req, res) => {
		res.status(404).type("text/plain").send("Not found");
	});

	// SPA fallback: serve index.html for client-side routes
	router.get("*path", (_req, res) => {
		res.sendFile("index.html", { root: clientDist });
	});

	app.use("/", router);

	// Catch-all error handler
	app.use(
		(
			err: Error,
			_req: express.Request,
			res: express.Response,
			_next: express.NextFunction,
		) => {
			if ((err as Error & { type?: string }).type === "entity.too.large") {
				res.status(413).json({
					error: {
						code: "FILE_TOO_LARGE",
						message: "File exceeds maximum size of 1 MB",
					},
				});
				return;
			}

			console.error(err);
			res.status(500).json({
				error: { code: "INTERNAL_ERROR", message: "Internal server error" },
			});
		},
	);

	return app;
}
