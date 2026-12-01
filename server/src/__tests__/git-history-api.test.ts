import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";

const repoName = "test-repo";
const repoRef = `root/${repoName}`;

function makeConfig(reposRoot: string): AppConfig {
	return {
		port: 3000,
		roots: [{ label: "root", path: reposRoot }],
		allowedLogins: [],
		allowWrites: false,
	};
}

// Helper to get the full hash of a commit by its message
function getHash(cwd: string, msg: string): string {
	return execSync(`git log --all --format=%H --grep="${msg}"`, { cwd })
		.toString()
		.trim();
}

describe("GET /api/git/log", () => {
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-git-log-"));
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);

		execSync("git init", { cwd: repoDir });
		execSync('git config user.email "test@test.com"', { cwd: repoDir });
		execSync('git config user.name "Test Author"', { cwd: repoDir });

		// Create 5 commits for pagination testing
		for (let i = 1; i <= 5; i++) {
			await fs.writeFile(path.join(repoDir, `file${i}.txt`), `content ${i}`);
			execSync(`git add file${i}.txt`, { cwd: repoDir });
			execSync(`git commit -m "commit ${i}"`, { cwd: repoDir });
		}

		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns all commits with default pagination", async () => {
		const res = await supertest(app).get(`/api/git/log?repo=${repoRef}`);

		expect(res.status).toBe(200);
		expect(res.body.commits).toBeArray();
		expect(res.body.commits.length).toBe(5);
		// Most recent commit first
		expect(res.body.commits[0].subject).toBe("commit 5");
		expect(res.body.commits[4].subject).toBe("commit 1");
	});

	test("each commit has expected fields", async () => {
		const res = await supertest(app).get(`/api/git/log?repo=${repoRef}`);

		expect(res.status).toBe(200);
		const commit = res.body.commits[0];
		expect(commit.hash).toMatch(/^[0-9a-f]{40}$/);
		expect(commit.author).toBe("Test Author");
		expect(commit.date).toBeTruthy();
		expect(commit.subject).toBe("commit 5");
	});

	test("respects limit parameter", async () => {
		const res = await supertest(app).get(
			`/api/git/log?repo=${repoRef}&limit=2`,
		);

		expect(res.status).toBe(200);
		expect(res.body.commits.length).toBe(2);
		expect(res.body.commits[0].subject).toBe("commit 5");
		expect(res.body.commits[1].subject).toBe("commit 4");
	});

	test("respects offset parameter", async () => {
		const res = await supertest(app).get(
			`/api/git/log?repo=${repoRef}&limit=2&offset=2`,
		);

		expect(res.status).toBe(200);
		expect(res.body.commits.length).toBe(2);
		expect(res.body.commits[0].subject).toBe("commit 3");
		expect(res.body.commits[1].subject).toBe("commit 2");
	});

	test("offset past end returns empty array", async () => {
		const res = await supertest(app).get(
			`/api/git/log?repo=${repoRef}&offset=100`,
		);

		expect(res.status).toBe(200);
		expect(res.body.commits).toEqual([]);
	});

	test("invalid limit defaults gracefully", async () => {
		const res = await supertest(app).get(
			`/api/git/log?repo=${repoRef}&limit=abc`,
		);

		expect(res.status).toBe(200);
		// Should fall back to default (25) and return all 5
		expect(res.body.commits.length).toBe(5);
	});
});

describe("GET /api/git/log (not a git repo)", () => {
	let reposRoot: string;
	let app: ReturnType<typeof createApp>;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-log-norepo-"));
		// A .git directory that is not a repository, which git refuses
		await fs.mkdir(path.join(reposRoot, "not-a-repo", ".git"), {
			recursive: true,
		});
		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns NOT_GIT_REPO error with status 400", async () => {
		const res = await supertest(app).get("/api/git/log?repo=root/not-a-repo");

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("NOT_GIT_REPO");
	});
});

describe("GET /api/git/commit/:hash", () => {
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;
	let commitHash: string;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-git-commit-"));
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);

		execSync("git init", { cwd: repoDir });
		execSync('git config user.email "test@test.com"', { cwd: repoDir });
		execSync('git config user.name "Test Author"', { cwd: repoDir });

		// First commit: add a file
		await fs.writeFile(path.join(repoDir, "alpha.txt"), "alpha content\n");
		execSync("git add alpha.txt", { cwd: repoDir });
		execSync('git commit -m "add alpha"', { cwd: repoDir });

		// Second commit: add another file, modify alpha
		await fs.writeFile(path.join(repoDir, "alpha.txt"), "alpha modified\n");
		await fs.writeFile(path.join(repoDir, "beta.txt"), "beta content\n");
		execSync("git add alpha.txt beta.txt", { cwd: repoDir });
		execSync('git commit -m "update alpha add beta"', { cwd: repoDir });

		commitHash = getHash(repoDir, "update alpha add beta");

		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns commit metadata and file list", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${commitHash}?repo=${repoRef}`,
		);

		expect(res.status).toBe(200);
		expect(res.body.hash).toBe(commitHash);
		expect(res.body.author).toBe("Test Author");
		expect(res.body.subject).toBe("update alpha add beta");
		expect(res.body.date).toBeTruthy();
		expect(res.body.files).toBeArray();
		expect(res.body.files.length).toBe(2);
	});

	test("file entries have path, status, additions, deletions", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${commitHash}?repo=${repoRef}`,
		);

		const alpha = res.body.files.find(
			(f: { path: string }) => f.path === "alpha.txt",
		);
		expect(alpha).toBeDefined();
		expect(alpha.status).toBe("M");
		expect(typeof alpha.additions).toBe("number");
		expect(typeof alpha.deletions).toBe("number");

		const beta = res.body.files.find(
			(f: { path: string }) => f.path === "beta.txt",
		);
		expect(beta).toBeDefined();
		expect(beta.status).toBe("A");
	});

	test("works with short hash (7 chars)", async () => {
		const shortHash = commitHash.slice(0, 7);
		const res = await supertest(app).get(
			`/api/git/commit/${shortHash}?repo=${repoRef}`,
		);

		expect(res.status).toBe(200);
		expect(res.body.hash).toBe(commitHash);
	});

	test("returns 400 for malformed hash", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/not-a-hash!?repo=${repoRef}`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("INVALID_HASH");
	});

	test("returns 400 for too-short hash (6 chars)", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/abcdef?repo=${repoRef}`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("INVALID_HASH");
	});

	test("returns 400 for uppercase hex", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/ABCDEF1?repo=${repoRef}`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("INVALID_HASH");
	});

	test("returns file list for root commit", async () => {
		const rootHash = getHash(repoDir, "add alpha");
		const res = await supertest(app).get(
			`/api/git/commit/${rootHash}?repo=${repoRef}`,
		);

		expect(res.status).toBe(200);
		expect(res.body.files).toBeArray();
		expect(res.body.files.length).toBe(1);
		expect(res.body.files[0].path).toBe("alpha.txt");
		expect(res.body.files[0].status).toBe("A");
	});

	test("returns 404 for valid but nonexistent hash", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?repo=${repoRef}`,
		);

		expect(res.status).toBe(404);
		expect(res.body.error.code).toBe("NOT_FOUND");
	});
});

describe("GET /api/git/commit/:hash (not a git repo)", () => {
	let reposRoot: string;
	let app: ReturnType<typeof createApp>;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-commit-norepo-"));
		// A .git directory that is not a repository, which git refuses
		await fs.mkdir(path.join(reposRoot, "not-a-repo", ".git"), {
			recursive: true,
		});
		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns NOT_GIT_REPO error with status 400", async () => {
		const res = await supertest(app).get(
			"/api/git/commit/abcdef1234567890abcdef1234567890abcdef12?repo=root/not-a-repo",
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("NOT_GIT_REPO");
	});
});

describe("GET /api/git/commit/:hash/diff", () => {
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;
	let firstHash: string;
	let secondHash: string;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "rift-git-commitdiff-"),
		);
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);

		execSync("git init", { cwd: repoDir });
		execSync("git config user.email 'test@test.com'", { cwd: repoDir });
		execSync("git config user.name 'Test'", { cwd: repoDir });

		// First commit: add a file
		await fs.writeFile(path.join(repoDir, "hello.txt"), "hello world\n");
		execSync("git add hello.txt", { cwd: repoDir });
		execSync('git commit -m "add hello"', { cwd: repoDir });
		firstHash = getHash(repoDir, "add hello");

		// Second commit: modify the file
		await fs.writeFile(path.join(repoDir, "hello.txt"), "hello universe\n");
		execSync("git add hello.txt", { cwd: repoDir });
		execSync('git commit -m "modify hello"', { cwd: repoDir });
		secondHash = getHash(repoDir, "modify hello");

		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns unified diff for a modified file", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${secondHash}/diff?repo=${repoRef}&path=hello.txt`,
		);

		expect(res.status).toBe(200);
		expect(res.body.truncated).toBe(false);
		expect(res.body.diff).toContain("-hello world");
		expect(res.body.diff).toContain("+hello universe");
	});

	test("returns diff for the first commit (no parent)", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${firstHash}/diff?repo=${repoRef}&path=hello.txt`,
		);

		expect(res.status).toBe(200);
		expect(res.body.truncated).toBe(false);
		expect(res.body.diff).toContain("+hello world");
	});

	test("returns 400 for malformed hash", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/ZZZZZZZZ/diff?repo=${repoRef}&path=hello.txt`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("INVALID_HASH");
	});

	test("returns 400 when path parameter is missing", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${secondHash}/diff?repo=${repoRef}`,
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("MISSING_PATH");
	});

	test("returns 403 for path traversal with ../", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${secondHash}/diff?repo=${repoRef}&path=../secret.txt`,
		);

		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("PATH_FORBIDDEN");
	});

	test("returns 403 for absolute path", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${secondHash}/diff?repo=${repoRef}&path=/etc/passwd`,
		);

		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("PATH_FORBIDDEN");
	});

	test("returns 403 for path traversal through a subdirectory", async () => {
		const res = await supertest(app).get(
			`/api/git/commit/${secondHash}/diff?repo=${repoRef}&path=sub/../../secret`,
		);

		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("PATH_FORBIDDEN");
	});

	test("works with short hash", async () => {
		const shortHash = secondHash.slice(0, 7);
		const res = await supertest(app).get(
			`/api/git/commit/${shortHash}/diff?repo=${repoRef}&path=hello.txt`,
		);

		expect(res.status).toBe(200);
		expect(res.body.diff).toContain("-hello world");
		expect(res.body.diff).toContain("+hello universe");
	});
});

describe("GET /api/git/commit/:hash/diff (not a git repo)", () => {
	let reposRoot: string;
	let app: ReturnType<typeof createApp>;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "rift-commitdiff-norepo-"),
		);
		// A .git directory that is not a repository, which git refuses
		await fs.mkdir(path.join(reposRoot, "not-a-repo", ".git"), {
			recursive: true,
		});
		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("returns NOT_GIT_REPO error with status 400", async () => {
		const res = await supertest(app).get(
			"/api/git/commit/abcdef1234567890abcdef1234567890abcdef12/diff?repo=root/not-a-repo&path=file.txt",
		);

		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe("NOT_GIT_REPO");
	});
});

describe("GET /api/git/commit/:hash (SHA-256 repo)", () => {
	let reposRoot: string;
	let app: ReturnType<typeof createApp>;
	let commitHash: string;

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-sha256-"));
		const repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);
		execSync("git init --object-format=sha256", { cwd: repoDir });
		execSync('git config user.email "test@test.com"', { cwd: repoDir });
		execSync('git config user.name "Test Author"', { cwd: repoDir });
		await fs.writeFile(path.join(repoDir, "alpha.txt"), "alpha\n");
		execSync("git add alpha.txt", { cwd: repoDir });
		execSync('git commit -m "add alpha"', { cwd: repoDir });
		commitHash = getHash(repoDir, "add alpha");
		app = createApp(makeConfig(reposRoot));
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("shows a commit and its diff by their 64-digit hash", async () => {
		expect(commitHash).toMatch(/^[0-9a-f]{64}$/);

		const commit = await supertest(app).get(
			`/api/git/commit/${commitHash}?repo=${repoRef}`,
		);
		expect(commit.status).toBe(200);
		expect(commit.body.hash).toBe(commitHash);

		const diff = await supertest(app).get(
			`/api/git/commit/${commitHash}/diff?repo=${repoRef}&path=alpha.txt`,
		);
		expect(diff.status).toBe(200);
		expect(diff.body.diff).toContain("+alpha");
	});
});
