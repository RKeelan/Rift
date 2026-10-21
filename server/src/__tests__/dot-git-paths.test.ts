import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";

// No path may reach into a .git, since git runs what its files there name: a
// hook, or a command in its config.

const isWindows = process.platform === "win32";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

// The fixture is built as the file loads, rather than in beforeAll, so that
// the tests needing a link or a short name the platform will not make are
// skipped rather than passed.
const reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-dot-git-"));
afterAll(async () => {
	await fs.rm(reposRoot, { recursive: true, force: true });
});

// repo/
//   .git/              the repository's own
//   .gitignore, .gitattributes, my.git, .github/x
//   sub/.git/          a nested repository, not absorbed
//   dotgit-link        a junction or symbolic link to .git
//   config-link        a symbolic link to .git/config, where allowed
// wt/.git              a linked worktree's .git file
const repoDir = path.join(reposRoot, "repo");
const worktreeDir = path.join(reposRoot, "wt");
const subDir = path.join(repoDir, "sub");
await fs.mkdir(repoDir);
git(repoDir, "init", "-q");
git(repoDir, "config", "user.email", "test@example.com");
git(repoDir, "config", "user.name", "Test");
const ordinary = [".gitignore", ".gitattributes", "my.git", ".github/x"];
await fs.mkdir(path.join(repoDir, ".github"));
for (const name of ordinary) {
	await fs.writeFile(path.join(repoDir, name), `${name}\n`);
}
git(repoDir, "add", "-A");
git(repoDir, "commit", "-q", "-m", "initial");
const commit = git(repoDir, "rev-parse", "HEAD").trim();
git(repoDir, "worktree", "add", "-q", "--detach", worktreeDir);
await fs.mkdir(subDir);
git(subDir, "init", "-q");

const configPath = path.join(repoDir, ".git", "config");
// Windows makes a symbolic link to a file only in Developer Mode or elevated,
// though anyone can make a junction to a directory.
async function link(
	target: string,
	name: string,
	type: "junction" | "file",
): Promise<boolean> {
	return fs
		.symlink(target, path.join(repoDir, name), type)
		.then(() => true)
		.catch(() => false);
}
const dirLinked = await link(
	path.join(repoDir, ".git"),
	"dotgit-link",
	"junction",
);
const fileLinked = await link(
	path.join(".git", "config"),
	"config-link",
	"file",
);
// A volume that makes 8.3 names lists .git's beside it, such as GIT~1.
const shortName = isWindows
	? (/<DIR>[ \t]+(\S+)[ \t]+\.git\r?$/m.exec(
			execFileSync("cmd", ["/c", "dir", "/x", "/a", repoDir], {
				encoding: "utf-8",
			}),
		)?.[1] ?? null)
	: null;

function makeConfig(): AppConfig {
	return {
		port: 3000,
		roots: [{ label: "root", path: reposRoot }],
		allowedLogins: [],
		allowWrites: true,
	};
}

const app = createApp(makeConfig());

async function snapshot(file: string): Promise<Buffer | null> {
	return fs.readFile(file).catch(() => null);
}

const PLANTED = "[core]\n\tfsmonitor = planted\n";

// Saves over `requested` as the editor would, with the target's own
// modification time, so a refusal can only be for the path.
async function save(
	repo: string,
	requested: string,
	target: string,
	content = PLANTED,
) {
	const stat = await fs.stat(target).catch(() => null);
	return supertest(app)
		.put("/api/files/content")
		.query({ repo, path: requested })
		.send({ content, expectedMtimeMs: stat?.mtimeMs ?? 0 });
}

async function expectReadRefused(repo: string, requested: string) {
	const res = await supertest(app)
		.get("/api/files/content")
		.query({ repo, path: requested });
	expect(res.status).toBe(403);
	expect(res.body.error.code).toBe("PATH_FORBIDDEN");
}

async function expectWriteRefused(
	repo: string,
	requested: string,
	target: string,
) {
	const before = await snapshot(target);
	const res = await save(repo, requested, target);
	expect(res.status).toBe(403);
	expect(res.body.error.code).toBe("PATH_FORBIDDEN");
	expect(await snapshot(target)).toEqual(before);
}

describe("paths into .git", () => {
	test("refuses reading and writing .git/config", async () => {
		await expectReadRefused("root/repo", ".git/config");
		await expectWriteRefused("root/repo", ".git/config", configPath);
	});

	test("refuses a new file under .git/hooks", async () => {
		const hook = path.join(repoDir, ".git", "hooks", "pre-commit");
		await expectWriteRefused("root/repo", ".git/hooks/pre-commit", hook);
		expect(await snapshot(hook)).toBeNull();
	});

	test("refuses a nested repository's .git", async () => {
		await expectReadRefused("root/repo", "sub/.git/config");
		await expectWriteRefused(
			"root/repo",
			"sub/.git/config",
			path.join(subDir, ".git", "config"),
		);
	});

	test("refuses a worktree's .git file", async () => {
		const gitFile = path.join(worktreeDir, ".git");
		expect((await fs.stat(gitFile)).isFile()).toBe(true);
		await expectReadRefused("root/wt", ".git");
		await expectWriteRefused("root/wt", ".git", gitFile);
	});

	test.skipIf(!dirLinked)("refuses a link to .git", async () => {
		await expectReadRefused("root/repo", "dotgit-link/config");
		await expectWriteRefused("root/repo", "dotgit-link/config", configPath);
		const res = await supertest(app)
			.get("/api/files")
			.query({ repo: "root/repo", path: "dotgit-link" });
		expect(res.status).toBe(403);
	});

	test.skipIf(!fileLinked)("refuses a link to a file in .git", async () => {
		await expectReadRefused("root/repo", "config-link");
		await expectWriteRefused("root/repo", "config-link", configPath);
	});

	test("refuses a repo name inside .git", async () => {
		const before = await snapshot(configPath);
		for (const repo of ["root/repo/.git", "root/repo/sub/.git"]) {
			const read = await supertest(app)
				.get("/api/files/content")
				.query({ repo, path: "config" });
			expect([403, 404]).toContain(read.status);
			const write = await save(repo, "config", configPath);
			expect([403, 404]).toContain(write.status);
			const list = await supertest(app).get("/api/files").query({ repo });
			expect([403, 404]).toContain(list.status);
		}
		expect(await snapshot(configPath)).toEqual(before);
	});

	test("refuses listing .git, and leaves it out of a listing", async () => {
		for (const dir of [".git", ".git/hooks", "sub/.git"]) {
			const res = await supertest(app)
				.get("/api/files")
				.query({ repo: "root/repo", path: dir });
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("PATH_FORBIDDEN");
		}
		for (const [repo, dir] of [
			["root/repo", "."],
			["root/repo", "sub"],
			["root/wt", "."],
		]) {
			const res = await supertest(app)
				.get("/api/files")
				.query({ repo, path: dir });
			expect(res.status).toBe(200);
			const names = res.body.entries.map((e: { name: string }) => e.name);
			expect(names).not.toContain(".git");
		}
	});

	test("refuses .git/config from every git endpoint that takes a path", async () => {
		const requests = [
			supertest(app).get("/api/git/diff"),
			supertest(app).get("/api/git/diff").query({ untracked: "true" }),
			supertest(app).get("/api/git/diff").query({ staged: "true" }),
			supertest(app).get("/api/git/base-content"),
			supertest(app).get("/api/git/open"),
			supertest(app).get(`/api/git/commit/${commit}/diff`),
		];
		for (const request of requests) {
			const res = await request.query({
				repo: "root/repo",
				path: ".git/config",
			});
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("PATH_FORBIDDEN");
		}
		// Staging an untracked file's lines reads its diff against nothing,
		// which git reads from whatever path it is given.
		for (const [action, body] of [
			["stage", { untracked: true, ranges: [[1, 1]] }],
			["stage", {}],
			["unstage", {}],
		] as const) {
			const res = await supertest(app)
				.post(`/api/git/${action}`)
				.query({ repo: "root/repo" })
				.send({ path: ".git/config", ...body });
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("PATH_FORBIDDEN");
		}
	});

	test("reads and writes files whose names only contain .git", async () => {
		for (const name of ordinary) {
			const target = path.join(repoDir, name);
			const read = await supertest(app)
				.get("/api/files/content")
				.query({ repo: "root/repo", path: name });
			expect(read.status).toBe(200);
			expect(read.text).toBe(`${name}\n`);

			const write = await save("root/repo", name, target, `${name} saved\n`);
			expect(write.status).toBe(200);
			expect(await fs.readFile(target, "utf-8")).toBe(`${name} saved\n`);
		}
		const res = await supertest(app)
			.get("/api/files")
			.query({ repo: "root/repo", path: "." });
		const names = res.body.entries.map((e: { name: string }) => e.name);
		expect(names).toEqual(
			expect.arrayContaining([".github", ...ordinary.slice(0, 3)]),
		);
	});
});

describe.if(isWindows)("Windows spellings of .git", () => {
	const spellings = [".GIT", ".git::$INDEX_ALLOCATION", ".git.", ".git. "];

	test("refuses reading and writing each spelling's config", async () => {
		for (const spelling of spellings) {
			await expectReadRefused("root/repo", `${spelling}/config`);
			await expectWriteRefused("root/repo", `${spelling}/config`, configPath);
		}
	});

	test("refuses a new hook under each spelling", async () => {
		const hook = path.join(repoDir, ".git", "hooks", "post-checkout");
		for (const spelling of spellings) {
			await expectWriteRefused(
				"root/repo",
				`${spelling}/hooks/post-checkout`,
				hook,
			);
		}
		expect(await snapshot(hook)).toBeNull();
	});

	test.skipIf(!shortName)("refuses .git's 8.3 short name", async () => {
		const name = shortName ?? "";
		const hook = path.join(repoDir, ".git", "hooks", "post-checkout");
		await expectReadRefused("root/repo", `${name}/config`);
		await expectWriteRefused("root/repo", `${name}/config`, configPath);
		await expectWriteRefused("root/repo", `${name}/hooks/post-checkout`, hook);
		expect(await snapshot(hook)).toBeNull();
	});
});
