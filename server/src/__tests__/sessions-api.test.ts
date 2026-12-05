import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";
import { parseSessionCommand } from "../routes/sessions.js";

// A launcher that records the path it was given, or fails with a message.
const LAUNCHER = `
const [mode, out, repo] = process.argv.slice(2);
if (mode === "fail") {
	process.stderr.write("Claude Code has not been trusted in this folder");
	process.exit(1);
}
require("node:fs").writeFileSync(out, repo);
`;

describe("POST /api/sessions", () => {
	let root: string;
	let launcher: string;
	let outFile: string;

	function makeApp(
		overrides: Partial<AppConfig>,
	): ReturnType<typeof createApp> {
		return createApp({
			port: 3000,
			roots: [{ label: "root", path: root }],
			allowedLogins: [],
			allowWrites: true,
			...overrides,
		});
	}

	function command(mode: "ok" | "fail"): string[] {
		return [process.execPath, launcher, mode, outFile, "{path}"];
	}

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "rift-sessions-api-"));
		await fs.mkdir(path.join(root, "alpha", ".git"), { recursive: true });
		await fs.mkdir(path.join(root, "plain"), { recursive: true });
		launcher = path.join(root, "launcher.cjs");
		await fs.writeFile(launcher, LAUNCHER);
		outFile = path.join(root, "launched.txt");
	});

	afterAll(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("runs the command with the repo's path", async () => {
		const app = makeApp({ sessionCommand: command("ok") });
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/alpha" });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ started: true });
		expect(await fs.readFile(outFile, "utf8")).toBe(path.join(root, "alpha"));
	});

	test("passes on what a failing launcher said", async () => {
		const app = makeApp({ sessionCommand: command("fail") });
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/alpha" });
		expect(res.status).toBe(500);
		expect(res.body.error.code).toBe("SESSION_FAILED");
		expect(res.body.error.message).toBe(
			"Claude Code has not been trusted in this folder",
		);
	});

	test("refuses a folder that is not a listed repo", async () => {
		const app = makeApp({ sessionCommand: command("ok") });
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/plain" });
		expect(res.status).toBe(404);
	});

	test("refuses a name that escapes its root", async () => {
		const app = makeApp({ sessionCommand: command("ok") });
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/../alpha" });
		expect(res.status).toBe(403);
	});

	test("is off without a session command", async () => {
		const app = makeApp({});
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/alpha" });
		expect(res.status).toBe(404);
		expect(res.body.error.code).toBe("SESSIONS_OFF");
	});

	test("is refused while writes are refused", async () => {
		const app = makeApp({ sessionCommand: command("ok"), allowWrites: false });
		const res = await supertest(app)
			.post("/api/sessions")
			.send({ repo: "root/alpha" });
		expect(res.status).toBe(403);
	});

	test("the repo list says whether sessions can be started", async () => {
		const on = await supertest(makeApp({ sessionCommand: command("ok") })).get(
			"/api/repos",
		);
		expect(on.body.canStartSessions).toBe(true);
		const off = await supertest(makeApp({})).get("/api/repos");
		expect(off.body.canStartSessions).toBe(false);
		const readOnly = await supertest(
			makeApp({ sessionCommand: command("ok"), allowWrites: false }),
		).get("/api/repos");
		expect(readOnly.body.canStartSessions).toBe(false);
	});
});

describe("parseSessionCommand", () => {
	test("is off when unset or blank", () => {
		expect(parseSessionCommand(undefined)).toBeNull();
		expect(parseSessionCommand("  ")).toBeNull();
	});

	test("reads an array of strings", () => {
		expect(parseSessionCommand('["pwsh", "-File", "{path}"]')).toEqual([
			"pwsh",
			"-File",
			"{path}",
		]);
	});

	test("refuses anything else", () => {
		expect(() => parseSessionCommand("pwsh -File x")).toThrow();
		expect(() => parseSessionCommand("[]")).toThrow();
		expect(() => parseSessionCommand('["pwsh", 1]')).toThrow();
		expect(() => parseSessionCommand('{"a": "b"}')).toThrow();
	});
});
