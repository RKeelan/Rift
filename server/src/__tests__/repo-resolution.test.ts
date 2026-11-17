import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { type AppConfig, createApp, labelRoots } from "../app.js";
import { resolveRepo, resolveRepoInRoots } from "../pathUtils.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function makeConfig(reposRoot: string): AppConfig {
	return {
		port: 3000,
		roots: [{ label: "root", path: reposRoot }],
		allowedLogins: [],
		allowWrites: false,
	};
}

// ---------------------------------------------------------------------------
// Unit tests for resolveRepo
// ---------------------------------------------------------------------------

describe("resolveRepo (unit)", () => {
	let reposRoot: string;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-resolve-unit-"));
		// A .git in the root itself, which `.` must not reach
		await fs.mkdir(path.join(reposRoot, ".git"));
		// Create a simple repo directory
		await fs.mkdir(path.join(reposRoot, "simple-repo", ".git"), {
			recursive: true,
		});
		// A linked worktree or a submodule, whose .git is a file
		await fs.mkdir(path.join(reposRoot, "worktree"));
		await fs.writeFile(
			path.join(reposRoot, "worktree", ".git"),
			"gitdir: /home/you/example/.git/worktrees/worktree\n",
		);
		// A repo one level too deep: org/nested-repo
		await fs.mkdir(path.join(reposRoot, "org", "nested-repo", ".git"), {
			recursive: true,
		});
		// A directory with no .git
		await fs.mkdir(path.join(reposRoot, "plain"));
		// Create a file (not a directory)
		await fs.writeFile(path.join(reposRoot, "not-a-dir"), "file content");
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("resolves a simple repo name to an absolute path", async () => {
		const result = await resolveRepo(reposRoot, "simple-repo");
		expect(result).toEqual({
			ok: true,
			path: path.join(reposRoot, "simple-repo"),
		});
	});

	test("resolves a child whose .git is a file", async () => {
		const result = await resolveRepo(reposRoot, "worktree");
		expect(result).toEqual({
			ok: true,
			path: path.join(reposRoot, "worktree"),
		});
	});

	test("does not find a child with no .git", async () => {
		const result = await resolveRepo(reposRoot, "plain");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("does not find a repo below a child (org/repo)", async () => {
		for (const name of ["org/nested-repo", "org\\nested-repo"]) {
			const result = await resolveRepo(reposRoot, name);
			expect(result).toEqual({ ok: false, reason: "not_found" });
		}
	});

	test("does not find a path into a repo, or one with a trailing separator", async () => {
		for (const name of ["simple-repo/.git", "simple-repo/", "simple-repo\\"]) {
			const result = await resolveRepo(reposRoot, name);
			expect(result).toEqual({ ok: false, reason: "not_found" });
		}
	});

	test("does not find the root itself", async () => {
		const result = await resolveRepo(reposRoot, ".");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("rejects empty repo name as forbidden", async () => {
		const result = await resolveRepo(reposRoot, "");
		expect(result).toEqual({ ok: false, reason: "forbidden" });
	});

	test("rejects repo name with .. as forbidden", async () => {
		const result = await resolveRepo(reposRoot, "../etc");
		expect(result).toEqual({ ok: false, reason: "forbidden" });
	});

	test("rejects repo name with embedded .. as forbidden", async () => {
		const result = await resolveRepo(reposRoot, "foo/../../../etc");
		expect(result).toEqual({ ok: false, reason: "forbidden" });
	});

	test("rejects absolute path as forbidden", async () => {
		const result = await resolveRepo(reposRoot, "/etc/passwd");
		expect(result).toEqual({ ok: false, reason: "forbidden" });
	});

	test("rejects nonexistent repo as not_found", async () => {
		const result = await resolveRepo(reposRoot, "does-not-exist");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("rejects path that resolves to a file as not_found", async () => {
		const result = await resolveRepo(reposRoot, "not-a-dir");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});
});

// ---------------------------------------------------------------------------
// Integration tests: repo resolution across all route families
// ---------------------------------------------------------------------------

describe("repo resolution across endpoints", () => {
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;
	let commitHash: string;
	const repoName = "test-repo";

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-repo-res-"));
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);

		// Initialise a git repo with one commit
		execSync("git init", { cwd: repoDir });
		execSync("git config user.email 'test@test.com'", { cwd: repoDir });
		execSync("git config user.name 'Test'", { cwd: repoDir });
		await fs.writeFile(path.join(repoDir, "file.txt"), "content\n");
		execSync("git add file.txt", { cwd: repoDir });
		execSync('git commit -m "init"', { cwd: repoDir });
		commitHash = execSync("git rev-parse HEAD", { cwd: repoDir })
			.toString()
			.trim();

		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	// -----------------------------------------------------------------------
	// Helper: endpoints that require a commit hash are computed lazily so
	// commitHash (set in beforeAll) is available.
	// -----------------------------------------------------------------------

	function absolutePathEndpoints(): Array<{ endpoint: string; label: string }> {
		return [
			{ endpoint: "/api/files?repo=/etc&path=.", label: "files listing" },
			{
				endpoint: "/api/files/content?repo=/etc&path=passwd",
				label: "files content",
			},
			{ endpoint: "/api/git/status?repo=/etc", label: "git status" },
			{ endpoint: "/api/git/log?repo=/etc", label: "git log" },
			{
				endpoint: `/api/git/commit/${commitHash}?repo=/etc`,
				label: "git commit",
			},
			{
				endpoint: `/api/git/commit/${commitHash}/diff?repo=/etc&path=file.txt`,
				label: "git commit diff",
			},
			{
				endpoint: "/api/git/diff?repo=/etc&path=file.txt",
				label: "git diff",
			},
		];
	}

	// -----------------------------------------------------------------------
	// Absolute path in repo parameter (should be 403)
	// -----------------------------------------------------------------------

	test("returns 403 for absolute path in repo across all endpoints", async () => {
		for (const { endpoint } of absolutePathEndpoints()) {
			const res = await supertest(app).get(endpoint);
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("REPO_FORBIDDEN");
		}
	});

	// -----------------------------------------------------------------------
	// Path traversal with .. in repo parameter (should be 403)
	// -----------------------------------------------------------------------

	function traversalEndpoints(): Array<{ endpoint: string; label: string }> {
		return [
			{
				endpoint: "/api/files/content?repo=../etc&path=passwd",
				label: "files content",
			},
			{ endpoint: "/api/git/log?repo=../etc", label: "git log" },
			{
				endpoint: `/api/git/commit/${commitHash}?repo=../etc`,
				label: "git commit",
			},
			{
				endpoint: `/api/git/commit/${commitHash}/diff?repo=../etc&path=file.txt`,
				label: "git commit diff",
			},
			{
				endpoint: "/api/git/diff?repo=../etc&path=file.txt",
				label: "git diff",
			},
		];
	}

	test("returns 403 for .. in repo across all endpoints", async () => {
		for (const { endpoint } of traversalEndpoints()) {
			const res = await supertest(app).get(endpoint);
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("REPO_FORBIDDEN");
		}
	});

	// -----------------------------------------------------------------------
	// Missing repo parameter (should be 400)
	// -----------------------------------------------------------------------

	function missingRepoEndpoints(): Array<{ endpoint: string; label: string }> {
		return [
			{ endpoint: "/api/git/log", label: "git log" },
			{
				endpoint: `/api/git/commit/${commitHash}`,
				label: "git commit",
			},
			{
				endpoint: `/api/git/commit/${commitHash}/diff?path=file.txt`,
				label: "git commit diff",
			},
			{ endpoint: "/api/git/diff?path=file.txt", label: "git diff" },
		];
	}

	test("returns 400 when repo parameter is missing across git endpoints", async () => {
		for (const { endpoint } of missingRepoEndpoints()) {
			const res = await supertest(app).get(endpoint);
			expect(res.status).toBe(400);
			expect(res.body.error.code).toBe("MISSING_REPO");
		}
	});

	// -----------------------------------------------------------------------
	// Nonexistent repo (should be 404)
	// -----------------------------------------------------------------------

	function nonexistentRepoEndpoints(): Array<{
		endpoint: string;
		label: string;
	}> {
		return [
			{
				endpoint: "/api/files/content?repo=root/no-such-repo&path=foo",
				label: "files content",
			},
			{ endpoint: "/api/git/log?repo=root/no-such-repo", label: "git log" },
			{
				endpoint: `/api/git/commit/${commitHash}?repo=root/no-such-repo`,
				label: "git commit",
			},
			{
				endpoint: `/api/git/commit/${commitHash}/diff?repo=root/no-such-repo&path=file.txt`,
				label: "git commit diff",
			},
			{
				endpoint: "/api/git/diff?repo=root/no-such-repo&path=file.txt",
				label: "git diff",
			},
			{
				endpoint: "/api/health?repo=root/no-such-repo",
				label: "health",
			},
		];
	}

	test("returns 404 for nonexistent repo across all endpoints", async () => {
		for (const { endpoint } of nonexistentRepoEndpoints()) {
			const res = await supertest(app).get(endpoint);
			expect(res.status).toBe(404);
			expect(res.body.error.code).toBe("NOT_FOUND");
		}
	});

	// -----------------------------------------------------------------------
	// Health endpoint edge cases
	// -----------------------------------------------------------------------

	test("health returns ok without gitRepo when no repo specified", async () => {
		const res = await supertest(app).get("/api/health");
		expect(res.status).toBe(200);
		expect(res.body.status).toBe("ok");
		expect(res.body.gitRepo).toBeUndefined();
	});

	test("health returns 403 for absolute repo path", async () => {
		const res = await supertest(app).get("/api/health?repo=/etc");
		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("REPO_FORBIDDEN");
	});

	test("health returns gitRepo: true for valid git repo", async () => {
		const res = await supertest(app).get(`/api/health?repo=root/${repoName}`);
		expect(res.status).toBe(200);
		expect(res.body.status).toBe("ok");
		expect(res.body.gitRepo).toBe(true);
		expect(res.body.writesAllowed).toBe(false);
	});

	test("health returns gitRepo: false for a .git that git refuses", async () => {
		// A .git directory that is not a repository, which git refuses
		await fs.mkdir(path.join(reposRoot, "refused", ".git"), {
			recursive: true,
		});
		const res = await supertest(app).get("/api/health?repo=root/refused");
		expect(res.status).toBe(200);
		expect(res.body.status).toBe("ok");
		expect(res.body.gitRepo).toBe(false);
		await fs.rm(path.join(reposRoot, "refused"), {
			recursive: true,
			force: true,
		});
	});
});

// ---------------------------------------------------------------------------
// Integration tests: a root serves only the repositories it lists
// ---------------------------------------------------------------------------

describe("serving only listed repositories", () => {
	let work: string;
	let reposRoot: string;
	let app: ReturnType<typeof createApp>;
	// Whether the platform let the test link a repo into the root
	let linked = false;

	function git(dir: string, command: string) {
		execSync(`git ${command}`, { cwd: dir, stdio: "pipe" });
	}

	async function makeRepo(dir: string) {
		await fs.mkdir(dir, { recursive: true });
		git(dir, "init");
		git(dir, "config user.email 'you@example.com'");
		git(dir, "config user.name 'You'");
		git(dir, "config core.autocrlf false");
		await fs.writeFile(path.join(dir, "file.txt"), "one\n");
		git(dir, "add file.txt");
		git(dir, 'commit -m "init"');
	}

	beforeAll(async () => {
		work = await fs.mkdtemp(path.join(os.tmpdir(), "rift-listed-"));
		reposRoot = path.join(work, "home");
		await makeRepo(path.join(reposRoot, "repo"));
		await fs.mkdir(path.join(reposRoot, "repo", "sub"));
		await fs.writeFile(
			path.join(reposRoot, "repo", "sub", "file.txt"),
			"in a repo's subdirectory\n",
		);

		// A folder beside the checkouts that is no repository
		await fs.mkdir(path.join(reposRoot, ".ssh"));
		await fs.writeFile(
			path.join(reposRoot, ".ssh", "file.txt"),
			"not to be served\n",
		);

		// A linked worktree, whose .git is a file
		git(path.join(reposRoot, "repo"), "worktree add ../worktree -b worktree");

		// A repo outside the root, linked into it. "junction" works on Windows
		// without elevated privileges, and is ignored elsewhere.
		await makeRepo(path.join(work, "elsewhere"));
		try {
			await fs.symlink(
				path.join(work, "elsewhere"),
				path.join(reposRoot, "linked"),
				"junction",
			);
			linked = true;
		} catch {
			// Symlinks may require elevated privileges; skip gracefully
		}

		app = createApp({
			port: 3000,
			roots: [{ label: "home", path: reposRoot }],
			allowedLogins: [],
			allowWrites: true,
		});
	});

	afterAll(async () => {
		// A link must be unlinked, not removed with what it points to
		if (linked) await fs.unlink(path.join(reposRoot, "linked"));
		await fs.rm(work, { recursive: true, force: true });
	});

	// A request from each endpoint family for file.txt in the named repo, the
	// save among them writing "saved" over it.
	async function requests(repo: string, dir: string) {
		const query = `repo=${encodeURIComponent(repo)}`;
		const { mtimeMs } = await fs.stat(path.join(dir, "file.txt"));
		return [
			await supertest(app).get(`/api/files?${query}`),
			await supertest(app).get(`/api/files/content?${query}&path=file.txt`),
			await supertest(app)
				.put(`/api/files/content?${query}&path=file.txt`)
				.send({ content: "saved\n", expectedMtimeMs: mtimeMs }),
			await supertest(app).get(`/api/git/status?${query}`),
			await supertest(app).get(`/api/git/diff?${query}&path=file.txt`),
			await supertest(app).get(`/api/health?${query}`),
		];
	}

	test("lists the repositories, and nothing else", async () => {
		const res = await supertest(app).get("/api/repos");
		const names = res.body.repos.map((r: { name: string }) => r.name);
		expect(names).toEqual(
			linked
				? ["home/linked", "home/repo", "home/worktree"]
				: ["home/repo", "home/worktree"],
		);
	});

	for (const [name, repo, dir] of [
		["a folder with no .git", ".ssh", ".ssh"],
		["a subdirectory of a repo", "repo/sub", "repo/sub"],
		[
			"a subdirectory of a repo, named with backslashes",
			"repo\\sub",
			"repo/sub",
		],
	]) {
		test(`does not serve ${name}, reading and writing nothing`, async () => {
			const filePath = path.join(reposRoot, dir, "file.txt");
			const before = await fs.readFile(filePath, "utf-8");

			for (const res of await requests(
				`home/${repo}`,
				path.dirname(filePath),
			)) {
				expect(res.status).toBe(404);
				expect(res.body.error.code).toBe("NOT_FOUND");
				expect(res.text).not.toContain(before.trim());
				// No git process ran for it
				expect(res.headers["server-timing"]).not.toContain("git;");
			}
			expect(await fs.readFile(filePath, "utf-8")).toBe(before);
		});
	}

	for (const [name, repo] of [
		["a linked worktree, whose .git is a file", "worktree"],
		["a repo linked into the root", "linked"],
	]) {
		test(`serves ${name}`, async () => {
			if (repo === "linked" && !linked) return;
			const dir = path.join(reposRoot, repo);
			await fs.writeFile(path.join(dir, "file.txt"), "two\n");

			const [list, content, save, status, diff, health] = await requests(
				`home/${repo}`,
				dir,
			);
			expect(list.status).toBe(200);
			expect(list.body.entries.map((e: { name: string }) => e.name)).toEqual([
				"file.txt",
			]);
			expect(content.status).toBe(200);
			expect(content.text).toBe("two\n");
			expect(save.status).toBe(200);
			expect(await fs.readFile(path.join(dir, "file.txt"), "utf-8")).toBe(
				"saved\n",
			);
			expect(status.status).toBe(200);
			expect(status.body.files).toEqual([
				{ path: "file.txt", status: "modified", staged: false },
			]);
			expect(diff.status).toBe(200);
			expect(diff.body.diff).toContain("+saved");
			expect(health.status).toBe(200);
			expect(health.body.gitRepo).toBe(true);
		});
	}
});

describe("resolveRepoInRoots", () => {
	let alphaRoot: string;
	let betaRoot: string;
	let roots: { label: string; path: string }[];

	beforeAll(async () => {
		alphaRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-root-alpha-"));
		betaRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-root-beta-"));
		await fs.mkdir(path.join(alphaRoot, "in-alpha", ".git"), {
			recursive: true,
		});
		// A repo inside a repo, such as a submodule
		await fs.mkdir(path.join(alphaRoot, "in-alpha", "sub", ".git"), {
			recursive: true,
		});
		await fs.mkdir(path.join(betaRoot, "in-beta", ".git"), {
			recursive: true,
		});
		roots = [
			{ label: "alpha", path: alphaRoot },
			{ label: "beta", path: betaRoot },
		];
	});

	afterAll(async () => {
		await fs.rm(alphaRoot, { recursive: true, force: true });
		await fs.rm(betaRoot, { recursive: true, force: true });
	});

	test("resolves a repo against the root its label names", async () => {
		const result = await resolveRepoInRoots(roots, "beta/in-beta");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.path).toBe(path.join(betaRoot, "in-beta"));
		}
	});

	test("accepts backslash-separated names", async () => {
		const result = await resolveRepoInRoots(roots, "alpha\\in-alpha");
		expect(result.ok).toBe(true);
	});

	test("does not find a name with a second separator", async () => {
		for (const name of [
			"alpha/in-alpha/sub",
			"alpha\\in-alpha\\sub",
			"alpha/in-alpha\\sub",
			"alpha/in-alpha/",
		]) {
			const result = await resolveRepoInRoots(roots, name);
			expect(result).toEqual({ ok: false, reason: "not_found" });
		}
	});

	test("does not find a repo that lives in a different root", async () => {
		const result = await resolveRepoInRoots(roots, "alpha/in-beta");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("rejects an unknown root label", async () => {
		const result = await resolveRepoInRoots(roots, "gamma/in-alpha");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("rejects traversal out of the named root", async () => {
		const traversal = `alpha/../${path.basename(betaRoot)}/in-beta`;
		const result = await resolveRepoInRoots(roots, traversal);
		expect(result).toEqual({ ok: false, reason: "forbidden" });
	});

	test("rejects absolute paths", async () => {
		const result = await resolveRepoInRoots(
			roots,
			path.join(betaRoot, "in-beta"),
		);
		expect(result.ok).toBe(false);
	});

	test("rejects an unqualified name", async () => {
		const result = await resolveRepoInRoots(roots, "in-alpha");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	test("rejects a bare root label with no repo", async () => {
		const result = await resolveRepoInRoots(roots, "alpha/");
		expect(result).toEqual({ ok: false, reason: "not_found" });
	});

	// A test cannot make a repo at a filesystem root, so this shows that a name
	// there is looked for as a child of the root rather than refused as an
	// escape, and that a repo deeper below it is not found.
	test("looks for a child of a filesystem root", async () => {
		const repoDir = path.join(alphaRoot, "in-alpha");
		const fsRoot = path.parse(repoDir).root;
		const [root] = labelRoots([fsRoot]);
		for (const name of ["rift-no-such-repo", path.relative(fsRoot, repoDir)]) {
			const result = await resolveRepoInRoots([root], `${root.label}/${name}`);
			expect(result).toEqual({ ok: false, reason: "not_found" });
		}
	});
});
