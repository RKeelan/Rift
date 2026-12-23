import {
	afterAll,
	afterEach,
	beforeAll,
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

const repoName = "test-repo";
const repoRef = `root/${repoName}`;

// A path as the shell that git runs a configured command in reads it, which
// on Windows is Git for Windows' sh, with forward slashes.
function shellPath(file: string): string {
	return file.split(path.sep).join("/");
}

describe("History under the user's settings", () => {
	let scratch: string;
	let repoDir: string;
	let markers: string;
	let app: ReturnType<typeof createApp>;
	// The commits, oldest first: the root, one that changes every file, and
	// one signed with an SSH key.
	let initial: string;
	let second: string;
	let signed: string;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
	}

	// The time of the commit made on `day`, which is in History's form too.
	function dated(day: number): string {
		return `2026-01-0${day}T00:00:00-05:00`;
	}

	// Commits what is staged on `day`, and returns the commit's hash.
	function commit(day: number, ...args: string[]): string {
		execFileSync("git", ["commit", "-q", ...args], {
			cwd: repoDir,
			env: {
				...process.env,
				GIT_AUTHOR_DATE: dated(day),
				GIT_COMMITTER_DATE: dated(day),
			},
		});
		return git("rev-parse", "HEAD").trim();
	}

	// A commit as History lists it.
	function entry(hash: string, day: number, subject: string) {
		return { hash, author: "You", date: dated(day), subject };
	}

	function short(revision: string): string {
		return git("rev-parse", "--short", revision).trim();
	}

	// A file's diff in a commit as git prints it with its default settings.
	function diffOf(name: string, commit: string, hunk: string[]): string {
		return [
			`diff --git a/${name} b/${name}`,
			`index ${short(`${commit}~:${name}`)}..${short(`${commit}:${name}`)} 100644`,
			`--- a/${name}`,
			`+++ b/${name}`,
			...hunk,
			"",
		].join("\n");
	}

	function get(endpoint: string, query = "") {
		return supertest(app).get(`/api/git/${endpoint}?repo=${repoRef}${query}`);
	}

	async function commitDiff(hash: string, name: string) {
		return (await get(`commit/${hash}/diff`, `&path=${name}`)).body;
	}

	async function write(name: string, content: string | Buffer) {
		await fs.writeFile(path.join(repoDir, name), content);
	}

	beforeAll(async () => {
		scratch = await fs.mkdtemp(path.join(os.tmpdir(), "rift-history-"));
		const reposRoot = path.join(scratch, "repos");
		repoDir = path.join(reposRoot, repoName);
		markers = path.join(scratch, "markers");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(markers);

		git("init", "-q");
		git("config", "user.email", "you@example.com");
		git("config", "user.name", "You");
		git("config", "core.autocrlf", "false");
		// A tracked file chooses a converting driver for b.txt, and for PDFs,
		// as Git for Windows' own attributes do.
		await write(
			".gitattributes",
			"b.txt diff=converted\n*.pdf diff=converted\n",
		);
		await write("a.txt", "one\n\ntwo\n");
		await write("b.txt", "alpha\n");
		await write("doc.pdf", Buffer.from("%PDF\0first\n"));
		git("add", ".");
		initial = commit(1, "-m", "initial");

		await write("a.txt", "one\n\nTWO\n");
		await write("b.txt", "ALPHA\n");
		await write("doc.pdf", Buffer.from("%PDF\0second\n"));
		git("add", ".");
		second = commit(2, "-m", "second café");

		const key = path.join(scratch, "key");
		try {
			execFileSync("ssh-keygen", [
				"-q",
				...["-t", "ed25519", "-N", "", "-C", "you@example.com", "-f", key],
			]);
		} catch (err) {
			throw new Error(
				`These tests sign a commit with a key from OpenSSH's ssh-keygen, which has to be on the PATH: ${err instanceof Error ? err.message : err}`,
				{ cause: err },
			);
		}
		git("config", "gpg.format", "ssh");
		git("config", "user.signingKey", shellPath(key));
		await write("a.txt", "one\n\nTWO\nthree\n");
		git("add", ".");
		signed = commit(3, "-S", "-m", "signed");

		// Signatures are checked against the key, by a program that leaves a
		// marker as it runs...
		const publicKey = (await fs.readFile(`${key}.pub`, "utf8"))
			.split(" ")
			.slice(0, 2)
			.join(" ");
		const allowed = path.join(scratch, "allowed-signers");
		await fs.writeFile(allowed, `you@example.com ${publicKey}\n`);
		git("config", "gpg.ssh.allowedSignersFile", shellPath(allowed));
		const checker = path.join(scratch, "check-signature");
		await fs.writeFile(
			checker,
			`#!/bin/sh\ntouch "${shellPath(markers)}/signature"\nexec ssh-keygen "$@"\n`,
			{ mode: 0o755 },
		);
		git("config", "gpg.ssh.program", shellPath(checker));
		git("config", "log.showSignature", "true");
		// ...a driver converts the text git diffs...
		git(
			"config",
			"diff.converted.textconv",
			`touch "${shellPath(markers)}/textconv"; sed s/^/converted:/`,
		);
		// ...and settings change the text git prints.
		git("config", "color.ui", "always");
		git("config", "diff.noprefix", "true");
		git("config", "diff.suppressBlankEmpty", "true");
		git("config", "log.showRoot", "false");
		git("config", "i18n.logOutputEncoding", "ISO-8859-1");

		app = createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: [],
			allowWrites: false,
		});
	});

	// The check of git run any other way leaves markers, which the next test
	// must not find.
	afterEach(async () => {
		await fs.rm(markers, { recursive: true, force: true });
		await fs.mkdir(markers);
	});

	afterAll(async () => {
		await fs.rm(scratch, { recursive: true, force: true });
	});

	test("lists the commits as they are", async () => {
		expect((await get("log")).body).toEqual({
			commits: [
				entry(signed, 3, "signed"),
				entry(second, 2, "second café"),
				entry(initial, 1, "initial"),
			],
		});
		expect(await fs.readdir(markers)).toEqual([]);
	});

	test("lists a commit's files as they are", async () => {
		expect((await get(`commit/${signed}`)).body).toEqual({
			...entry(signed, 3, "signed"),
			files: [{ path: "a.txt", additions: 1, deletions: 0, status: "M" }],
		});
		expect((await get(`commit/${second}`)).body).toEqual({
			...entry(second, 2, "second café"),
			files: [
				{ path: "a.txt", additions: 1, deletions: 1, status: "M" },
				{ path: "b.txt", additions: 1, deletions: 1, status: "M" },
				{ path: "doc.pdf", additions: 0, deletions: 0, status: "M" },
			],
		});
		expect(await fs.readdir(markers)).toEqual([]);
	});

	// Starts git fourteen times, which a busy machine can stretch past the
	// default five seconds.
	test("answers with a commit's diff of a file in git's default form", async () => {
		expect(await commitDiff(signed, "a.txt")).toEqual({
			diff: diffOf("a.txt", signed, [
				"@@ -1,3 +1,4 @@",
				" one",
				" ",
				" TWO",
				"+three",
			]),
			truncated: false,
		});
		expect(await commitDiff(second, "a.txt")).toEqual({
			diff: diffOf("a.txt", second, [
				"@@ -1,3 +1,3 @@",
				" one",
				" ",
				"-two",
				"+TWO",
			]),
			truncated: false,
		});
		expect(await commitDiff(second, "b.txt")).toEqual({
			diff: diffOf("b.txt", second, ["@@ -1 +1 @@", "-alpha", "+ALPHA"]),
			truncated: false,
		});
		// A binary file that a driver would convert to text stays binary.
		expect(await commitDiff(second, "doc.pdf")).toEqual({
			diff: [
				"diff --git a/doc.pdf b/doc.pdf",
				`index ${short(`${initial}:doc.pdf`)}..${short(`${second}:doc.pdf`)} 100644`,
				"Binary files a/doc.pdf and b/doc.pdf differ",
				"",
			].join("\n"),
			truncated: false,
		});
		const created = short(`${initial}:a.txt`);
		expect(await commitDiff(initial, "a.txt")).toEqual({
			diff: [
				"diff --git a/a.txt b/a.txt",
				"new file mode 100644",
				`index ${"0".repeat(created.length)}..${created}`,
				"--- /dev/null",
				"+++ b/a.txt",
				"@@ -0,0 +1,3 @@",
				"+one",
				"+",
				"+two",
				"",
			].join("\n"),
			truncated: false,
		});
		expect(await fs.readdir(markers)).toEqual([]);
	}, 20_000);

	// git run any other way follows the settings, which shows that they were
	// there to be followed.
	test("the settings hold for git run any other way", async () => {
		expect(git("log", "-1", "--format=%H", signed)).toContain(
			'Good "git" signature',
		);
		const converted = git("show", "--format=", second, "--", "b.txt");
		expect(converted).toContain("converted:alpha");
		expect(converted).toContain("\x1b[");
		expect(converted).toContain("--- b.txt");
		expect(git("show", "--format=", initial, "--", "a.txt")).toBe("");
		const subject = execFileSync("git", ["log", "-1", "--format=%s", second], {
			cwd: repoDir,
		});
		expect(subject.toString("latin1")).toBe("second café\n");
		expect((await fs.readdir(markers)).sort()).toEqual([
			"signature",
			"textconv",
		]);
	});
});
