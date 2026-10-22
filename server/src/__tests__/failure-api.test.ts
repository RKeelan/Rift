import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { createApp } from "../app.js";
import { gitCommand } from "../runGit.js";

const repoRef = "root/test-repo";

describe("a failure's message", () => {
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;
	let logged: Mock<typeof console.error>;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
	}

	// Says that a message names neither the repository nor the home directory
	// by absolute path, with either separator. A home directory that is the
	// file system's root, as in some containers, is in every path.
	async function expectNoAbsolutePath(message: string) {
		const home = os.homedir();
		const paths = [reposRoot, await fs.realpath(reposRoot)];
		if (home !== path.parse(home).root) paths.push(home);
		for (const form of paths.flatMap((p) => [p, p.replaceAll("\\", "/")])) {
			expect(message.toLowerCase()).not.toContain(form.toLowerCase());
		}
	}

	beforeEach(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-failure-"));
		repoDir = path.join(reposRoot, "test-repo");
		await fs.mkdir(repoDir);
		git("init", "-q");
		git("config", "user.email", "you@example.com");
		git("config", "user.name", "You");
		git("config", "core.autocrlf", "false");
		await fs.writeFile(path.join(repoDir, "a.txt"), "one\ntwo\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "initial");
		app = createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: [],
			allowWrites: true,
		});
		logged = spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(async () => {
		logged.mockRestore();
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	test("gives git's reason for a locked index without the repository's path", async () => {
		// A change staged on the first line and one left unstaged on the
		// second, so that each request has something to do.
		await fs.writeFile(path.join(repoDir, "a.txt"), "ONE\ntwo\n");
		git("add", "a.txt");
		await fs.writeFile(path.join(repoDir, "a.txt"), "ONE\nTWO\n");
		// The lock another git process holds while it writes the index, which
		// git names by its absolute path.
		await fs.writeFile(path.join(repoDir, ".git", "index.lock"), "");

		for (const [endpoint, body] of [
			["stage", { path: "a.txt" }],
			["stage", { path: "a.txt", ranges: [[2, 2]] }],
			["unstage", { path: "a.txt" }],
			["unstage", { path: "a.txt", ranges: [[1, 1]] }],
			["commit", { message: "Change a" }],
		] as const) {
			const res = await supertest(app)
				.post(`/api/git/${endpoint}?repo=${repoRef}`)
				.send(body);

			expect(res.status).toBe(500);
			expect(res.body.error.code).toBe("GIT_ERROR");
			expect(res.body.error.message).toContain(
				"Unable to create '.git/index.lock': File exists.",
			);
			await expectNoAbsolutePath(res.body.error.message);
		}

		// The server's log has the whole of it, command and paths included.
		const log = logged.mock.calls.map((call) => call.join(" ")).join("\n");
		expect(log).toContain(
			`GIT_ERROR in ${repoDir}: git add -- a.txt exited with code 128`,
		);
		expect(log.replaceAll("\\", "/").toLowerCase()).toContain(
			`${(await fs.realpath(repoDir)).replaceAll("\\", "/")}/.git/index.lock`.toLowerCase(),
		);
	});

	test("gives git's reason for a diff it cannot read without the repository's path", async () => {
		// An order file git cannot read fails every diff with changes in it,
		// naming the file as configured, by its absolute path.
		git("config", "diff.orderFile", path.join(repoDir, "missing-order"));
		await fs.writeFile(path.join(repoDir, "a.txt"), "ONE\ntwo\n");

		const res = await supertest(app).get(
			`/api/git/open?repo=${repoRef}&path=a.txt&parts=unstagedDiff,index`,
		);

		expect(res.status).toBe(200);
		expect(res.body.index).toEqual({ content: "one\ntwo\n" });
		expect(res.body.unstagedDiff.status).toBe(500);
		expect(res.body.unstagedDiff.error.code).toBe("GIT_ERROR");
		expect(res.body.unstagedDiff.error.message).toContain(
			"failed to read orderfile 'missing-order'",
		);
		await expectNoAbsolutePath(res.body.unstagedDiff.error.message);
	});

	test("says how to trust a repository the server's user does not own", async () => {
		await fs.writeFile(path.join(repoDir, "a.txt"), "ONE\ntwo\n");
		git("add", "a.txt");
		// git's switch for testing its ownership check, set in the environment
		// runGit starts git in. A `safe.directory` in the machine's global or
		// system configuration, such as a CI runner's `*`, would trust the
		// repository all the same, so git reads neither here.
		const globalConfig = path.join(path.dirname(repoDir), "global.gitconfig");
		await fs.writeFile(globalConfig, "");
		const env = (await gitCommand()).env ?? process.env;
		const saved = {
			GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL,
			GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
		};
		env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
		env.GIT_CONFIG_GLOBAL = globalConfig;
		env.GIT_CONFIG_NOSYSTEM = "1";
		try {
			const status = await supertest(app).get(
				`/api/git/status?repo=${repoRef}`,
			);
			const commit = await supertest(app)
				.post(`/api/git/commit?repo=${repoRef}`)
				.send({ message: "Change a" });
			const open = await supertest(app).get(
				`/api/git/open?repo=${repoRef}&path=a.txt&parts=unstagedDiff,index`,
			);

			for (const error of [
				status.body.error,
				commit.body.error,
				open.body.unstagedDiff.error,
				open.body.index.error,
			]) {
				expect(error.code).toBe("DUBIOUS_OWNERSHIP");
				expect(error.message).toContain("safe.directory");
			}
		} finally {
			delete env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete env[name];
				else env[name] = value;
			}
		}
	});

	// The superuser writes a read-only file all the same.
	test.skipIf(process.getuid?.() === 0)(
		"gives the file system's reason for a save it refuses without the file's path",
		async () => {
			const file = path.join(repoDir, "a.txt");
			await fs.chmod(file, 0o444);
			try {
				const { mtimeMs } = await fs.stat(file);

				const res = await supertest(app)
					.put(`/api/files/content?repo=${repoRef}&path=a.txt`)
					.send({ content: "ONE\ntwo\n", expectedMtimeMs: mtimeMs });

				expect(res.status).toBe(500);
				expect(res.body.error.code).toBe("WRITE_FAILED");
				expect(res.body.error.message).toMatch(/^(EACCES|EPERM)\b/);
				expect(res.body.error.message).toContain("'a.txt'");
				await expectNoAbsolutePath(res.body.error.message);
				expect(await fs.readFile(file, "utf8")).toBe("one\ntwo\n");
			} finally {
				await fs.chmod(file, 0o644);
			}
		},
	);
});
