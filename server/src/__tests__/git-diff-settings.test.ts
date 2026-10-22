import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { createApp } from "../app.js";
import { gitCommand } from "../runGit.js";

const repoName = "test-repo";
const repoRef = `root/${repoName}`;

// The files' text, as committed and as changed. A changed line ends in a
// space, which a patch whose whitespace git fixes would lose, and an empty
// line sits among a.txt's context, which a diff could print without its
// leading space.
const A_HEAD = "one\ntwo\n\nfour\n";
const A_CHANGED = "one\nTWO \n\nFOUR\n";
const B_HEAD = "alpha\nbeta\n";
const B_CHANGED = "alpha\nBETA \n";
const C_UNTRACKED = "first \nsecond\n";

// A path as the shell that git runs a configured command in reads it, which
// on Windows is Git for Windows' sh, with forward slashes.
function shellPath(file: string): string {
	return file.split(path.sep).join("/");
}

describe("diffs under the user's diff settings", () => {
	let scratch: string;
	let repoDir: string;
	let markers: string;
	let app: ReturnType<typeof createApp>;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
	}

	// A command for git to run in place of its own diff, which leaves a marker
	// named after it in `markers` and then runs `then`.
	function marking(name: string, then: string): string {
		return `touch "${shellPath(markers)}/${name}"; ${then}`;
	}

	function blob(revision: string): string {
		return git("rev-parse", revision).trim();
	}

	function workingBlob(name: string): string {
		return git("hash-object", name).trim();
	}

	// A one-file diff as git prints it with its default settings, from blob
	// `from` to blob `to`.
	function diffOf(
		name: string,
		from: string,
		to: string,
		hunk: string[],
	): string {
		return [
			`diff --git a/${name} b/${name}`,
			`index ${from}..${to} 100644`,
			`--- a/${name}`,
			`+++ b/${name}`,
			...hunk,
			"",
		].join("\n");
	}

	function getDiff(name: string, query = "") {
		return supertest(app).get(
			`/api/git/diff?repo=${repoRef}&path=${name}${query}`,
		);
	}

	// The blob ids on the `index` line of the diff the editor would draw.
	async function blobs(name: string, query = ""): Promise<string> {
		const res = await getDiff(name, query);
		const found = /^index ([0-9a-f]+\.\.[0-9a-f]+)/m.exec(res.body.diff)?.[1];
		if (!found) throw new Error(`no index line in the diff of ${name}`);
		return found;
	}

	function post(action: string, body: object) {
		return supertest(app).post(`/api/git/${action}?repo=${repoRef}`).send(body);
	}

	// git run any other way runs the configured commands in place of its diff
	// and prints the diff in the user's form, which shows that the settings
	// were there to be followed.
	async function expectSettingsFollowedOutsideRift() {
		const external = git("diff", "HEAD", "--", "a.txt", "b.txt");
		expect(external).toContain("command a.txt");
		expect(external).toContain("external b.txt");
		const internal = git("diff", "--no-ext-diff", "HEAD", "--", "b.txt");
		expect(internal).toContain("\x1b[");
		expect(internal).toContain("converted:alpha");
		expect((await fs.readdir(markers)).sort()).toEqual([
			"command",
			"external",
			"textconv",
		]);
	}

	beforeEach(async () => {
		scratch = await fs.mkdtemp(path.join(os.tmpdir(), "rift-diff-settings-"));
		const reposRoot = path.join(scratch, "repos");
		repoDir = path.join(reposRoot, repoName);
		markers = path.join(scratch, "markers");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(markers);

		git("init", "-q");
		git("config", "user.email", "you@example.com");
		git("config", "user.name", "You");
		git("config", "core.autocrlf", "false");
		await fs.writeFile(path.join(repoDir, "a.txt"), A_HEAD);
		await fs.writeFile(path.join(repoDir, "b.txt"), B_HEAD);
		// A tracked file chooses which configured driver diffs each file.
		await fs.writeFile(
			path.join(repoDir, ".gitattributes"),
			"a.txt diff=driven\nb.txt diff=converted\n",
		);
		git("add", ".");
		git("commit", "-q", "-m", "initial");

		// Settings that run a program in place of git's diff, each replacing
		// the diff's text...
		git("config", "diff.external", marking("external", "echo external"));
		git("config", "diff.driven.command", marking("command", "echo command"));
		git(
			"config",
			"diff.converted.textconv",
			marking("textconv", "sed s/^/converted:/"),
		);
		// ...and settings that change the text, or the patch git applies.
		git("config", "color.diff", "always");
		git("config", "diff.noprefix", "true");
		git("config", "diff.context", "0");
		git("config", "diff.suppressBlankEmpty", "true");
		git("config", "apply.whitespace", "fix");

		app = createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: [],
			allowWrites: true,
		});
	});

	afterEach(async () => {
		await fs.rm(scratch, { recursive: true, force: true });
	});

	// Each starts git a few dozen times, which can outlast the default five
	// seconds on a busy machine.
	test("saving, diffing and opening answer with git's own diff, in its default form", async () => {
		const { mtimeMs } = await fs.stat(path.join(repoDir, "a.txt"));
		const saved = await supertest(app)
			.put(`/api/files/content?repo=${repoRef}&path=a.txt`)
			.send({ content: A_CHANGED, expectedMtimeMs: mtimeMs, context: {} });
		expect(saved.status).toBe(200);
		const unstagedA = diffOf(
			"a.txt",
			blob("HEAD:a.txt"),
			workingBlob("a.txt"),
			["@@ -1,4 +1,4 @@", " one", "-two", "+TWO ", " ", "-four", "+FOUR"],
		);
		expect(saved.body.context.unstagedDiff.diff).toBe(unstagedA);
		expect((await getDiff("a.txt")).body.diff).toBe(unstagedA);

		await fs.writeFile(path.join(repoDir, "b.txt"), B_CHANGED);
		git("add", "b.txt");
		const stagedB = diffOf("b.txt", blob("HEAD:b.txt"), blob(":b.txt"), [
			"@@ -1,2 +1,2 @@",
			" alpha",
			"-beta",
			"+BETA ",
		]);
		expect((await getDiff("b.txt", "&staged=true")).body.diff).toBe(stagedB);

		await fs.writeFile(path.join(repoDir, "c.txt"), C_UNTRACKED);
		expect((await getDiff("c.txt", "&untracked=true")).body).toEqual({
			diff: [
				"diff --git a/c.txt b/c.txt",
				"new file mode 100644",
				`index ${"0".repeat(40)}..${workingBlob("c.txt")}`,
				"--- /dev/null",
				"+++ b/c.txt",
				"@@ -0,0 +1,2 @@",
				"+first ",
				"+second",
				"",
			].join("\n"),
			truncated: false,
			exact: true,
		});

		const openedA = await supertest(app).get(
			`/api/git/open?repo=${repoRef}&path=a.txt`,
		);
		expect(openedA.body).toEqual({
			file: { content: A_CHANGED, mtimeMs: saved.body.mtimeMs },
			unstagedDiff: { diff: unstagedA, truncated: false },
			stagedDiff: { diff: "", truncated: false },
			index: { content: A_HEAD },
			head: { content: A_HEAD },
		});
		const openedB = await supertest(app).get(
			`/api/git/open?repo=${repoRef}&path=b.txt&parts=unstagedDiff,stagedDiff,index,head`,
		);
		expect(openedB.body).toEqual({
			unstagedDiff: { diff: "", truncated: false },
			stagedDiff: { diff: stagedB, truncated: false },
			index: { content: B_CHANGED },
			head: { content: B_HEAD },
		});

		expect(await fs.readdir(markers)).toEqual([]);
		await expectSettingsFollowedOutsideRift();
	}, 20_000);

	test("staging and unstaging by line act on exactly the lines picked", async () => {
		await fs.writeFile(path.join(repoDir, "a.txt"), A_CHANGED);
		await fs.writeFile(path.join(repoDir, "b.txt"), B_CHANGED);
		await fs.writeFile(path.join(repoDir, "c.txt"), C_UNTRACKED);

		const staged = await post("stage", {
			path: "a.txt",
			ranges: [[2, 2]],
			expectedBlobs: await blobs("a.txt"),
			context: {},
		});
		expect(staged.status).toBe(200);
		expect(git("show", ":a.txt")).toBe("one\nTWO \n\nfour\n");
		expect(staged.body.context.stagedDiff.diff).toBe(
			diffOf("a.txt", blob("HEAD:a.txt"), blob(":a.txt"), [
				"@@ -1,4 +1,4 @@",
				" one",
				"-two",
				"+TWO ",
				" ",
				" four",
			]),
		);
		expect(staged.body.context.unstagedDiff.diff).toBe(
			diffOf("a.txt", blob(":a.txt"), workingBlob("a.txt"), [
				"@@ -1,4 +1,4 @@",
				" one",
				" TWO ",
				" ",
				"-four",
				"+FOUR",
			]),
		);

		const unstaged = await post("unstage", {
			path: "a.txt",
			ranges: [[2, 2]],
			expectedBlobs: await blobs("a.txt", "&staged=true"),
		});
		expect(unstaged.status).toBe(200);
		expect(git("show", ":a.txt")).toBe(A_HEAD);

		const stagedB = await post("stage", {
			path: "b.txt",
			ranges: [[2, 2]],
			expectedBlobs: await blobs("b.txt"),
		});
		expect(stagedB.status).toBe(200);
		expect(git("show", ":b.txt")).toBe(B_CHANGED);

		const stagedC = await post("stage", {
			path: "c.txt",
			ranges: [[1, 1]],
			expectedBlobs: await blobs("c.txt", "&untracked=true"),
			untracked: true,
		});
		expect(stagedC.status).toBe(200);
		expect(git("show", ":c.txt")).toBe("first \n");

		expect(await fs.readdir(markers)).toEqual([]);
		await expectSettingsFollowedOutsideRift();
	}, 20_000);
});

describe("staging by line under GIT_DIFF_OPTS", () => {
	const LINES = Array.from({ length: 12 }, (_, n) => `${n + 1}\n`);
	let reposRoot: string;
	let repoDir: string;
	let app: ReturnType<typeof createApp>;
	// The environment the runner starts git with: on Windows its own copy of
	// the server's, and elsewhere the server's itself. The variable goes into
	// it for these tests alone.
	let gitEnv: NodeJS.ProcessEnv;
	let saved: string | undefined;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
	}

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-diff-opts-"));
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);
		git("init", "-q");
		git("config", "user.email", "you@example.com");
		git("config", "user.name", "You");
		git("config", "core.autocrlf", "false");
		await fs.writeFile(path.join(repoDir, "a.txt"), LINES.join(""));
		git("add", ".");
		git("commit", "-q", "-m", "initial");

		app = createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: [],
			allowWrites: true,
		});

		gitEnv = (await gitCommand()).env ?? process.env;
		saved = gitEnv.GIT_DIFF_OPTS;
		gitEnv.GIT_DIFF_OPTS = "--unified=0";
	});

	afterAll(async () => {
		if (saved === undefined) delete gitEnv.GIT_DIFF_OPTS;
		else gitEnv.GIT_DIFF_OPTS = saved;
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	// A diff without context would put the inserted line at the end of the
	// file, since a patch that inserts lines with none around them has nothing
	// to place them by.
	test("stages a line inserted mid-file where it was inserted", async () => {
		const changed = [...LINES.slice(0, 5), "NEW\n", ...LINES.slice(5)].join("");
		await fs.writeFile(path.join(repoDir, "a.txt"), changed);
		const diff = await supertest(app).get(
			`/api/git/diff?repo=${repoRef}&path=a.txt`,
		);
		const blobs = /^index ([0-9a-f]+\.\.[0-9a-f]+)/m.exec(diff.body.diff)?.[1];

		const res = await supertest(app)
			.post(`/api/git/stage?repo=${repoRef}`)
			.send({ path: "a.txt", ranges: [[6, 6]], expectedBlobs: blobs });

		expect(res.status).toBe(200);
		expect(git("show", ":a.txt")).toBe(changed);
	});
});

describe("a submodule's diffs under diff.submodule", () => {
	let scratch: string;
	let repoDir: string;
	let subDir: string;
	let markers: string;
	let app: ReturnType<typeof createApp>;
	// The superproject's commit that moves the submodule from `first` to
	// `second`, and `third`, where the submodule has moved since, unstaged.
	let moved: string;
	let first: string;
	let second: string;
	let third: string;

	function git(cwd: string, ...args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8" });
	}

	// Commits `text` as the submodule's x.txt, and returns the commit's hash.
	async function commitInSubmodule(text: string): Promise<string> {
		await fs.writeFile(path.join(subDir, "x.txt"), text);
		git(subDir, "add", ".");
		git(subDir, "commit", "-q", "-m", text);
		return git(subDir, "rev-parse", "HEAD").trim();
	}

	// Stages the submodule at `commit` in the superproject.
	function link(commit: string): void {
		git(
			repoDir,
			"update-index",
			"--add",
			"--cacheinfo",
			`160000,${commit},sub`,
		);
	}

	// The submodule's diff as git prints it with its default settings, from
	// commit `from` to commit `to`, the `index` line naming each as `name`
	// gives it.
	function submoduleDiff(
		from: string,
		to: string,
		name: (commit: string) => string,
	): string {
		return [
			"diff --git a/sub b/sub",
			`index ${name(from)}..${name(to)} 160000`,
			"--- a/sub",
			"+++ b/sub",
			"@@ -1 +1 @@",
			`-Subproject commit ${from}`,
			`+Subproject commit ${to}`,
			"",
		].join("\n");
	}

	beforeAll(async () => {
		scratch = await fs.mkdtemp(path.join(os.tmpdir(), "rift-submodule-"));
		const reposRoot = path.join(scratch, "repos");
		repoDir = path.join(reposRoot, repoName);
		subDir = path.join(repoDir, "sub");
		markers = path.join(scratch, "markers");
		await fs.mkdir(subDir, { recursive: true });
		await fs.mkdir(markers);

		for (const dir of [repoDir, subDir]) {
			git(dir, "init", "-q");
			git(dir, "config", "user.email", "you@example.com");
			git(dir, "config", "user.name", "You");
			git(dir, "config", "core.autocrlf", "false");
		}
		// A tracked file in the submodule gives its x.txt a driver.
		await fs.writeFile(
			path.join(subDir, ".gitattributes"),
			"x.txt diff=converted\n",
		);
		first = await commitInSubmodule("one\n");
		link(first);
		git(repoDir, "commit", "-q", "-m", "add the submodule");
		second = await commitInSubmodule("two\n");
		link(second);
		git(repoDir, "commit", "-q", "-m", "move the submodule");
		moved = git(repoDir, "rev-parse", "HEAD").trim();
		third = await commitInSubmodule("three\n");

		git(
			subDir,
			"config",
			"diff.converted.textconv",
			`touch "${shellPath(markers)}/textconv"; sed s/^/converted:/`,
		);

		app = createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: [],
			allowWrites: false,
		});
	});

	// The check of git run any other way leaves a marker, which the next test
	// must not find.
	afterEach(async () => {
		await fs.rm(markers, { recursive: true, force: true });
		await fs.mkdir(markers);
	});

	afterAll(async () => {
		await fs.rm(scratch, { recursive: true, force: true });
	});

	// diff.submodule=diff starts another git to diff the submodule's files,
	// which runs their drivers whatever the first git was told, and =log
	// lists the submodule's commits in place of the diff. Each form comes with
	// what git run any other way prints in it.
	const FORMS = [
		["diff", "converted:three"],
		["log", "  > three"],
	];

	test.each(FORMS)(
		"History reads the change in git's default form under diff.submodule=%s",
		async (form) => {
			git(repoDir, "config", "diff.submodule", form);
			const res = await supertest(app).get(
				`/api/git/commit/${moved}/diff?repo=${repoRef}&path=sub`,
			);
			expect(res.body).toEqual({
				diff: submoduleDiff(first, second, (commit) =>
					git(repoDir, "rev-parse", "--short", commit).trim(),
				),
				truncated: false,
			});
			expect(await fs.readdir(markers)).toEqual([]);
		},
	);

	test.each(FORMS)(
		"the editor reads the change in git's default form under diff.submodule=%s",
		async (form, followed) => {
			git(repoDir, "config", "diff.submodule", form);
			const res = await supertest(app).get(
				`/api/git/diff?repo=${repoRef}&path=sub`,
			);
			expect(res.body).toEqual({
				diff: submoduleDiff(second, third, (commit) => commit),
				truncated: false,
			});
			expect(await fs.readdir(markers)).toEqual([]);

			// git run any other way follows the setting.
			expect(git(repoDir, "diff", "--", "sub")).toContain(followed);
		},
	);
});
