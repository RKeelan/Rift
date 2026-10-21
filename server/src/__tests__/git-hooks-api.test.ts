import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";

const repoName = "test-repo";
const repoRef = `root/${repoName}`;

// The hooks that saving, staging, unstaging and committing would fire: a
// commit fires the first five, and writing the index the last.
const HOOKS = [
	"pre-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"reference-transaction",
	"post-index-change",
];

function makeConfig(reposRoot: string): AppConfig {
	return {
		port: 3000,
		roots: [{ label: "root", path: reposRoot }],
		allowedLogins: [],
		allowWrites: true,
	};
}

// A path as a hook's shell reads it, which on Windows is Git for Windows'
// sh, with forward slashes.
function shellPath(file: string): string {
	return file.split(path.sep).join("/");
}

describe("git commands Rift runs", () => {
	let scratch: string;
	let repoDir: string;
	let markers: string;
	let app: ReturnType<typeof createApp>;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
	}

	// Writes each hook as a script that leaves a marker named after it in
	// `markers`. The pre-commit hook then runs each command the tracked
	// .pre-commit-config.yaml names, as the pre-commit framework's does.
	async function writeHooks(dir: string) {
		await fs.mkdir(dir, { recursive: true });
		for (const name of HOOKS) {
			const hook = path.join(dir, name);
			let script = `#!/bin/sh\ntouch "${shellPath(markers)}/${name}"\n`;
			if (name === "pre-commit") {
				script += `sed -n 's/^ *entry: //p' .pre-commit-config.yaml | while read -r entry; do sh -c "$entry"; done\n`;
			}
			await fs.writeFile(hook, script);
			await fs.chmod(hook, 0o755);
		}
	}

	function post(action: string, body: object) {
		return supertest(app).post(`/api/git/${action}?repo=${repoRef}`).send(body);
	}

	// The blob ids on the `index` line of the diff the editor would draw.
	async function blobs(staged: boolean): Promise<string> {
		const res = await supertest(app).get(
			`/api/git/diff?repo=${repoRef}&path=a.txt&staged=${staged}`,
		);
		const found = /^index ([0-9a-f]+\.\.[0-9a-f]+)/m.exec(res.body.diff)?.[1];
		if (!found) throw new Error("no index line in the diff of a.txt");
		return found;
	}

	// Saves, opens, stages and unstages a.txt, whole and by line, and commits
	// it, through the API, checking that each step does what it should.
	async function changeThroughRift() {
		const { mtimeMs } = await fs.stat(path.join(repoDir, "a.txt"));
		const saved = await supertest(app)
			.put(`/api/files/content?repo=${repoRef}&path=a.txt`)
			.send({
				content: "one\nTWO\nthree\nFOUR\n",
				expectedMtimeMs: mtimeMs,
				context: {},
			});
		expect(saved.status).toBe(200);

		const opened = await supertest(app).get(
			`/api/git/open?repo=${repoRef}&path=a.txt`,
		);
		expect(opened.status).toBe(200);
		expect(opened.body.unstagedDiff.diff).toContain("+TWO");

		expect((await post("stage", { path: "a.txt" })).status).toBe(200);
		expect(git("show", ":a.txt")).toBe("one\nTWO\nthree\nFOUR\n");

		expect((await post("unstage", { path: "a.txt" })).status).toBe(200);
		expect(git("show", ":a.txt")).toBe("one\ntwo\nthree\nfour\n");

		const stagedLines = await post("stage", {
			path: "a.txt",
			ranges: [
				[2, 2],
				[4, 4],
			],
			expectedBlobs: await blobs(false),
			context: {},
		});
		expect(stagedLines.status).toBe(200);
		expect(git("show", ":a.txt")).toBe("one\nTWO\nthree\nFOUR\n");

		const unstagedLines = await post("unstage", {
			path: "a.txt",
			ranges: [[4, 4]],
			expectedBlobs: await blobs(true),
			context: {},
		});
		expect(unstagedLines.status).toBe(200);
		expect(git("show", ":a.txt")).toBe("one\nTWO\nthree\nfour\n");

		expect((await post("commit", { message: "Change a" })).status).toBe(200);
		expect(git("log", "-1", "--format=%s")).toBe("Change a\n");
		expect(git("show", "HEAD:a.txt")).toBe("one\nTWO\nthree\nfour\n");
	}

	// git run any other way runs every hook, which shows that the hooks were
	// there to be run.
	async function expectHooksRunOutsideRift() {
		git("add", "a.txt");
		git("commit", "-q", "-m", "Change a again");
		expect((await fs.readdir(markers)).sort()).toEqual(
			[...HOOKS, "tracked-command"].sort(),
		);
	}

	beforeEach(async () => {
		scratch = await fs.mkdtemp(path.join(os.tmpdir(), "rift-git-hooks-"));
		const reposRoot = path.join(scratch, "repos");
		repoDir = path.join(reposRoot, repoName);
		markers = path.join(scratch, "markers");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(markers);

		git("init", "-q");
		git("config", "user.email", "you@example.com");
		git("config", "user.name", "You");
		git("config", "core.autocrlf", "false");
		await fs.writeFile(path.join(repoDir, "a.txt"), "one\ntwo\nthree\nfour\n");
		await fs.writeFile(
			path.join(repoDir, ".pre-commit-config.yaml"),
			[
				"repos:",
				"  - repo: local",
				"    hooks:",
				"      - id: marker",
				"        name: marker",
				"        language: system",
				`        entry: touch "${shellPath(markers)}/tracked-command"`,
				"",
			].join("\n"),
		);
		git("add", ".");
		git("commit", "-q", "-m", "initial");

		app = createApp(makeConfig(reposRoot));
	});

	afterEach(async () => {
		await fs.rm(scratch, { recursive: true, force: true });
	});

	// Each starts git a few dozen times, which can outlast the default five
	// seconds on a busy machine.
	test("run none of the hooks in the repository's hooks directory", async () => {
		await writeHooks(path.join(repoDir, ".git", "hooks"));

		await changeThroughRift();

		expect(await fs.readdir(markers)).toEqual([]);
		await expectHooksRunOutsideRift();
	}, 20_000);

	test("run none of the hooks in the directory the repository's config names", async () => {
		const hooks = path.join(scratch, "hooks");
		await writeHooks(hooks);
		git("config", "core.hooksPath", shellPath(hooks));

		await changeThroughRift();

		expect(await fs.readdir(markers)).toEqual([]);
		await expectHooksRunOutsideRift();
	}, 20_000);
});
