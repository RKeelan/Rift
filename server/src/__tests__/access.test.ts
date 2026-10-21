import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type express from "express";
import supertest from "supertest";
import {
	classifyRequest,
	decideAccess,
	isAllowedHost,
	isLoopbackHost,
	parseAllowedHosts,
	parseAllowedLogins,
	parseAllowWrites,
	resolveHost,
} from "../access.js";
import { type AppConfig, createApp } from "../app.js";

const ALLOWED = new Set(["you@example.com"]);
const TAILNET_HOST = "machine.example-tailnet.ts.net";
const HOSTS = new Set([TAILNET_HOST]);

// What a request from a tailnet user carries once `tailscale serve` has
// forwarded it: the name the client used, as `Host` and `X-Forwarded-Host`,
// and the caller's identity.
function tailnetHeaders(login: string): Record<string, string> {
	return {
		host: TAILNET_HOST,
		"tailscale-user-login": login,
		"tailscale-user-name": "Someone",
		"tailscale-user-profile-pic": "https://example.com/pic.png",
		"tailscale-headers-info": "https://tailscale.com/s/serve-headers",
		"x-forwarded-for": "100.64.0.2",
		"x-forwarded-host": TAILNET_HOST,
		"x-forwarded-proto": "https",
	};
}

describe("classifyRequest", () => {
	test("treats a request without proxy headers as local", () => {
		expect(
			classifyRequest({ host: "127.0.0.1:13000", "user-agent": "curl" }),
		).toEqual({ kind: "local", host: "127.0.0.1:13000" });
	});

	test("records a missing Host as null", () => {
		expect(classifyRequest({ "user-agent": "curl" })).toEqual({
			kind: "local",
			host: null,
		});
	});

	test("reads the host and login from a tailnet request", () => {
		expect(classifyRequest(tailnetHeaders("you@example.com"))).toEqual({
			kind: "proxied",
			host: TAILNET_HOST,
			login: "you@example.com",
			funnel: false,
		});
	});

	test.each([
		["x-forwarded-for", "100.64.0.2"],
		["forwarded", "for=100.64.0.2"],
		["x-real-ip", "100.64.0.2"],
		["via", "1.1 proxy"],
		["tailscale-headers-info", "https://tailscale.com/s/serve-headers"],
		["tailscale-funnel-request", "?1"],
	])("treats %s alone as a sign of a proxy", (name, value) => {
		const origin = classifyRequest({ [name]: value });
		expect(origin.kind).toBe("proxied");
	});

	test("flags Funnel requests", () => {
		const origin = classifyRequest({
			"tailscale-funnel-request": "?1",
			"x-forwarded-for": "203.0.113.9",
		});
		expect(origin).toEqual({
			kind: "proxied",
			host: null,
			login: null,
			funnel: true,
		});
	});
});

describe("decideAccess", () => {
	test("allows a local request that names a loopback host", () => {
		expect(
			decideAccess(
				{ kind: "local", host: "localhost:13000" },
				new Set(),
				new Set(),
			),
		).toEqual({ allowed: true });
	});

	test("allows a local request that names an allowed host", () => {
		expect(
			decideAccess({ kind: "local", host: TAILNET_HOST }, ALLOWED, HOSTS),
		).toEqual({ allowed: true });
	});

	test("refuses a local request that names another host", () => {
		expect(
			decideAccess(
				{ kind: "local", host: "evil.example:13000" },
				ALLOWED,
				HOSTS,
			),
		).toEqual({ allowed: false, reason: "host-not-allowed" });
	});

	test("refuses a local request without a Host", () => {
		expect(decideAccess({ kind: "local", host: null }, ALLOWED, HOSTS)).toEqual(
			{ allowed: false, reason: "host-not-allowed" },
		);
	});

	test("allows a proxied request from an allowed login to an allowed host", () => {
		const origin = classifyRequest(tailnetHeaders("you@example.com"));
		expect(decideAccess(origin, ALLOWED, HOSTS)).toEqual({ allowed: true });
	});

	// A page that points its own domain at 127.0.0.1 reaches the server without
	// passing through tailscaled, so it can send any identity header it likes.
	test("refuses an allowed login that names another host", () => {
		const origin = classifyRequest({
			...tailnetHeaders("you@example.com"),
			host: "evil.example:13000",
		});
		expect(decideAccess(origin, ALLOWED, HOSTS)).toEqual({
			allowed: false,
			reason: "host-not-allowed",
		});
	});

	test("refuses every proxied request when no hosts are allowed", () => {
		const origin = classifyRequest(tailnetHeaders("you@example.com"));
		for (const hosts of [parseAllowedHosts(undefined), parseAllowedHosts("")]) {
			expect(decideAccess(origin, ALLOWED, new Set(hosts))).toEqual({
				allowed: false,
				reason: "host-not-allowed",
			});
		}
	});

	test("refuses a proxied request from another login", () => {
		const origin = classifyRequest(tailnetHeaders("someone@example.com"));
		expect(decideAccess(origin, ALLOWED, HOSTS)).toEqual({
			allowed: false,
			reason: "login-not-allowed",
		});
	});

	test("refuses a proxied request that carries no login", () => {
		const origin = classifyRequest({
			host: TAILNET_HOST,
			"x-forwarded-for": "100.64.0.2",
		});
		expect(decideAccess(origin, ALLOWED, HOSTS)).toEqual({
			allowed: false,
			reason: "no-login",
		});
	});

	test("refuses Funnel requests even with an allowed login", () => {
		const origin = classifyRequest({
			...tailnetHeaders("you@example.com"),
			"tailscale-funnel-request": "?1",
		});
		expect(decideAccess(origin, ALLOWED, HOSTS)).toEqual({
			allowed: false,
			reason: "funnel",
		});
	});

	test("compares logins case-insensitively", () => {
		const allowed = new Set(parseAllowedLogins("You@Example.com"));
		const origin = classifyRequest(tailnetHeaders("yOU@example.COM"));
		expect(decideAccess(origin, allowed, HOSTS)).toEqual({ allowed: true });
	});

	test("refuses every proxied request when the list is empty", () => {
		const origin = classifyRequest(tailnetHeaders("you@example.com"));
		expect(
			decideAccess(origin, new Set(parseAllowedLogins("")), HOSTS),
		).toEqual({
			allowed: false,
			reason: "login-not-allowed",
		});
		expect(
			decideAccess(origin, new Set(parseAllowedLogins(undefined)), HOSTS)
				.allowed,
		).toBe(false);
	});
});

describe("parseAllowedLogins", () => {
	test("splits on commas, trims, and lower-cases", () => {
		expect(parseAllowedLogins(" A@x.com, b@Y.com ,,")).toEqual([
			"a@x.com",
			"b@y.com",
		]);
	});

	test("returns an empty list when unset or blank", () => {
		expect(parseAllowedLogins(undefined)).toEqual([]);
		expect(parseAllowedLogins("  ,  ")).toEqual([]);
	});
});

describe("parseAllowWrites", () => {
	test.each(["1", "true", "TRUE", "yes", "on", " 1 "])(
		"treats %p as allowing writes",
		(value) => {
			expect(parseAllowWrites(value)).toBe(true);
		},
	);

	test.each([undefined, "", "0", "false", "no", "off", "enabled"])(
		"treats %p as refusing writes",
		(value) => {
			expect(parseAllowWrites(value)).toBe(false);
		},
	);
});

describe("loopback check", () => {
	test.each([
		"127.0.0.1",
		"127.12.34.56",
		"::1",
		"0:0:0:0:0:0:0:1",
		"localhost",
		"LOCALHOST",
	])("accepts %s", (host) => {
		expect(isLoopbackHost(host)).toBe(true);
	});

	test.each([
		"0.0.0.0",
		"::",
		"192.168.1.10",
		"100.101.102.103",
		"128.0.0.1",
		"::ffff:192.168.1.10",
		"example.com",
		"localhost.example.com",
		"",
	])("rejects %p", (host) => {
		expect(isLoopbackHost(host)).toBe(false);
	});

	test("defaults to 127.0.0.1 when HOST is unset or blank", () => {
		expect(resolveHost(undefined)).toBe("127.0.0.1");
		expect(resolveHost("  ")).toBe("127.0.0.1");
	});

	test("returns a loopback HOST unchanged", () => {
		expect(resolveHost("::1")).toBe("::1");
	});

	test("refuses a non-loopback HOST with an explanation", () => {
		expect(() => resolveHost("0.0.0.0")).toThrow(
			/HOST=0\.0\.0\.0 is not a loopback address.*tailscale serve/,
		);
	});
});

describe("parseAllowedHosts", () => {
	test("splits on commas, trims, and lower-cases", () => {
		expect(
			parseAllowedHosts(" Machine.Example-Tailnet.ts.net, 100.101.102.103 ,,"),
		).toEqual([TAILNET_HOST, "100.101.102.103"]);
	});

	test("returns an empty list when unset or blank", () => {
		expect(parseAllowedHosts(undefined)).toEqual([]);
		expect(parseAllowedHosts("  ,  ")).toEqual([]);
	});

	test.each([
		`https://${TAILNET_HOST}`,
		`${TAILNET_HOST}:443`,
		`${TAILNET_HOST}/rift`,
		`*.example-tailnet.ts.net`,
		`${TAILNET_HOST}.`,
		"[fd7a:115c:a1e0::1]",
		"fd7a:115c:a1e0::1",
		"you@example.com",
	])("refuses %p with an explanation", (entry) => {
		expect(() => parseAllowedHosts(`${TAILNET_HOST},${entry}`)).toThrow(
			/RIFT_ALLOWED_HOSTS entry ".*" is not a host name.*without a scheme, port or path/,
		);
	});
});

describe("Host check", () => {
	test.each([
		"127.0.0.1",
		"127.0.0.1:13000",
		"127.12.34.56:8080",
		"localhost",
		"localhost:13000",
		"LocalHost:5173",
		"[::1]",
		"[::1]:13000",
		"[0:0:0:0:0:0:0:1]:13000",
	])("accepts the loopback host %s", (host) => {
		expect(isAllowedHost(host, new Set())).toBe(true);
	});

	test.each([
		TAILNET_HOST,
		`${TAILNET_HOST}:443`,
		`${TAILNET_HOST}:8443`,
		"Machine.Example-Tailnet.TS.net",
	])("accepts the allowed host %s", (host) => {
		expect(isAllowedHost(host, HOSTS)).toBe(true);
	});

	test.each([
		null,
		"",
		"evil.example",
		"evil.example:13000",
		"127.0.0.1.evil.example",
		"127.0.0.1.evil.example:13000",
		"localhost.evil.example:13000",
		`${TAILNET_HOST}.evil.example`,
		`evil.example@${TAILNET_HOST}`,
		"evil.example@127.0.0.1",
		"other.example-tailnet.ts.net",
		"0.0.0.0:13000",
		"[::]:13000",
		"::1",
		"[::1",
		"[localhost]:13000",
		"localhost:http",
	])("rejects %p", (host) => {
		expect(isAllowedHost(host, HOSTS)).toBe(false);
	});

	test("accepts only loopback hosts when none are allowed", () => {
		expect(isAllowedHost(TAILNET_HOST, new Set())).toBe(false);
		expect(isAllowedHost("127.0.0.1:13000", new Set())).toBe(true);
	});
});

const repoName = "test-repo";
const repoRef = `root/${repoName}`;

describe("gates in the app", () => {
	let reposRoot: string;
	let repoDir: string;

	function appWith(overrides: Partial<AppConfig> = {}) {
		return createApp({
			port: 3000,
			roots: [{ label: "root", path: reposRoot }],
			allowedLogins: ["you@example.com"],
			allowedHosts: [TAILNET_HOST],
			allowWrites: false,
			...overrides,
		});
	}

	function git(command: string): string {
		return execSync(`git ${command}`, { cwd: repoDir, encoding: "utf-8" });
	}

	async function readNotes(): Promise<{ content: string; mtimeMs: number }> {
		const file = path.join(repoDir, "notes.txt");
		const [content, stat] = await Promise.all([
			fs.readFile(file, "utf-8"),
			fs.stat(file),
		]);
		return { content, mtimeMs: stat.mtimeMs };
	}

	beforeAll(async () => {
		reposRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rift-access-"));
		repoDir = path.join(reposRoot, repoName);
		await fs.mkdir(repoDir);
		git("init");
		git("config user.email test@test.com");
		git("config user.name Test");
		await fs.writeFile(path.join(repoDir, "notes.txt"), "one\ntwo\n");
		await fs.writeFile(path.join(repoDir, "staged.txt"), "staged\n");
		git("add notes.txt staged.txt");
		git('commit -m "initial"');
		// One unstaged and one staged change for the stage and unstage requests.
		await fs.writeFile(path.join(repoDir, "notes.txt"), "one\nTWO\n");
		await fs.writeFile(path.join(repoDir, "staged.txt"), "staged again\n");
		git("add staged.txt");
	});

	afterAll(async () => {
		await fs.rm(reposRoot, { recursive: true, force: true });
	});

	// Sends a request without a Host header, which only HTTP/1.0 allows; the
	// server answers an HTTP/1.1 request without one with a 400 before the app
	// sees it.
	async function requestWithoutHost(
		app: express.Express,
		url: string,
	): Promise<string> {
		const server = app.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const { port } = server.address() as net.AddressInfo;
			return await new Promise<string>((resolve, reject) => {
				const socket = net.connect(port, "127.0.0.1", () => {
					socket.write(`GET ${url} HTTP/1.0\r\n\r\n`);
				});
				let response = "";
				socket.setEncoding("utf-8");
				socket.on("data", (chunk) => {
					response += chunk;
				});
				socket.on("end", () => resolve(response));
				socket.on("error", reject);
			});
		} finally {
			server.close();
		}
	}

	describe("identity gate", () => {
		test("allows a request without proxy headers", async () => {
			const res = await supertest(appWith()).get("/api/health");
			expect(res.status).toBe(200);
		});

		test.each([
			"127.0.0.1:13000",
			"localhost:13000",
			"[::1]:13000",
			"localhost",
			TAILNET_HOST,
		])("allows a request without proxy headers to %s", async (host) => {
			const res = await supertest(appWith())
				.get("/api/health")
				.set("host", host);
			expect(res.status).toBe(200);
		});

		test.each([
			"evil.example:13000",
			"127.0.0.1.evil.example:13000",
			"localhost.evil.example:13000",
		])("refuses a request without proxy headers to %s", async (host) => {
			const res = await supertest(appWith())
				.get(`/api/files/content?repo=${repoRef}&path=notes.txt`)
				.set("host", host);
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("ACCESS_DENIED");
			expect(res.text).not.toContain("TWO");
		});

		test("refuses a request without proxy headers or a Host", async () => {
			const response = await requestWithoutHost(
				appWith(),
				`/api/files/content?repo=${repoRef}&path=notes.txt`,
			);
			expect(response).toStartWith("HTTP/1.1 403");
			expect(response).toContain("ACCESS_DENIED");
			expect(response).not.toContain("TWO");
		});

		test("refuses a spoofed x-forwarded-for without a login", async () => {
			const res = await supertest(appWith())
				.get("/api/repos")
				.set("x-forwarded-for", "100.64.0.2");
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("ACCESS_DENIED");
		});

		test("allows a request from an allowed login to an allowed host", async () => {
			const res = await supertest(appWith())
				.get("/api/repos")
				.set(tailnetHeaders("You@example.com"));
			expect(res.status).toBe(200);
			expect(res.body.repos.map((r: { name: string }) => r.name)).toContain(
				repoRef,
			);
		});

		test("ignores the port of an allowed host", async () => {
			const res = await supertest(appWith())
				.get("/api/health")
				.set({
					...tailnetHeaders("you@example.com"),
					host: `${TAILNET_HOST}:8443`,
				});
			expect(res.status).toBe(200);
		});

		test("matches allowed hosts case-insensitively", async () => {
			const app = appWith({
				allowedHosts: parseAllowedHosts("Machine.Example-Tailnet.TS.net"),
			});
			const res = await supertest(app)
				.get("/api/health")
				.set({
					...tailnetHeaders("you@example.com"),
					host: "MACHINE.example-tailnet.ts.NET",
				});
			expect(res.status).toBe(200);
		});

		test("refuses every proxied request when no hosts are allowed", async () => {
			const app = appWith({ allowedHosts: parseAllowedHosts(undefined) });
			const res = await supertest(app)
				.get("/api/health")
				.set(tailnetHeaders("you@example.com"));
			expect(res.status).toBe(403);
			expect(res.body.error.message).toContain("RIFT_ALLOWED_HOSTS");
		});

		// A page that points its own domain at 127.0.0.1 reaches the server
		// without passing through tailscaled, so nothing replaces the identity
		// headers it sends. Only its Host gives it away.
		describe("an allowed login sent to another host", () => {
			const forged = {
				...tailnetHeaders("you@example.com"),
				host: "evil.example:13000",
			};

			test("cannot read a file", async () => {
				const warn = spyOn(console, "warn");
				try {
					const res = await supertest(appWith())
						.get(`/api/files/content?repo=${repoRef}&path=notes.txt`)
						.set(forged);
					expect(res.status).toBe(403);
					expect(res.body.error.code).toBe("ACCESS_DENIED");
					expect(res.text).not.toContain("TWO");
					expect(warn).toHaveBeenCalledWith(
						expect.stringContaining("host-not-allowed (evil.example:13000)"),
					);
				} finally {
					warn.mockRestore();
				}
			});

			test("cannot save a file", async () => {
				const before = await readNotes();
				const res = await supertest(appWith({ allowWrites: true }))
					.put(`/api/files/content?repo=${repoRef}&path=notes.txt`)
					.set(forged)
					.send({ content: "overwritten\n", expectedMtimeMs: before.mtimeMs });
				expect(res.status).toBe(403);
				expect(res.body.error.code).toBe("ACCESS_DENIED");
				expect(await readNotes()).toEqual(before);
			});
		});

		test("refuses a request from another login", async () => {
			const res = await supertest(appWith())
				.get("/api/repos")
				.set(tailnetHeaders("someone@example.com"));
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("ACCESS_DENIED");
		});

		test("refuses Funnel requests", async () => {
			const res = await supertest(appWith())
				.get("/api/health")
				.set("host", TAILNET_HOST)
				.set("tailscale-funnel-request", "?1")
				.set("x-forwarded-for", "203.0.113.9");
			expect(res.status).toBe(403);
		});

		test("refuses every proxied request when no logins are allowed", async () => {
			const res = await supertest(appWith({ allowedLogins: [] }))
				.get("/api/health")
				.set(tailnetHeaders("you@example.com"));
			expect(res.status).toBe(403);
		});

		test("covers the client as well as the API", async () => {
			for (const url of ["/", "/index.html", "/files"]) {
				const res = await supertest(appWith())
					.get(url)
					.set("x-forwarded-for", "100.64.0.2");
				expect(res.status).toBe(403);
			}
		});

		test("refuses a disallowed write before the write switch sees it", async () => {
			const res = await supertest(appWith({ allowWrites: true }))
				.post(`/api/git/stage?repo=${repoRef}`)
				.set("x-forwarded-for", "100.64.0.2")
				.send({ path: "notes.txt" });
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("ACCESS_DENIED");
			expect(git("diff --cached --name-only").trim()).toBe("staged.txt");
		});
	});

	describe("write switch", () => {
		test("refuses PUT /api/files/content and leaves the file alone", async () => {
			const before = await readNotes();
			const res = await supertest(appWith())
				.put(`/api/files/content?repo=${repoRef}&path=notes.txt`)
				.send({ content: "overwritten\n", expectedMtimeMs: before.mtimeMs });
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("WRITES_DISABLED");
			expect((await readNotes()).content).toBe(before.content);
		});

		test("refuses POST /api/git/stage and leaves the index alone", async () => {
			for (const body of [
				{ path: "notes.txt" },
				{ path: "notes.txt", ranges: [[2, 2]] },
			]) {
				const res = await supertest(appWith())
					.post(`/api/git/stage?repo=${repoRef}`)
					.send(body);
				expect(res.status).toBe(403);
				expect(res.body.error.code).toBe("WRITES_DISABLED");
			}
			expect(git("diff --cached --name-only").trim()).toBe("staged.txt");
		});

		test("refuses POST /api/git/unstage and leaves the index alone", async () => {
			for (const body of [
				{ path: "staged.txt" },
				{ path: "staged.txt", ranges: [[1, 1]] },
			]) {
				const res = await supertest(appWith())
					.post(`/api/git/unstage?repo=${repoRef}`)
					.send(body);
				expect(res.status).toBe(403);
				expect(res.body.error.code).toBe("WRITES_DISABLED");
			}
			expect(git("diff --cached --name-only").trim()).toBe("staged.txt");
		});

		test("refuses writes from an allowed login too", async () => {
			const res = await supertest(appWith())
				.post(`/api/git/stage?repo=${repoRef}`)
				.set(tailnetHeaders("you@example.com"))
				.send({ path: "notes.txt" });
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("WRITES_DISABLED");
		});

		test("refuses a write method on any path", async () => {
			const res = await supertest(appWith()).delete("/api/anything");
			expect(res.status).toBe(403);
			expect(res.body.error.code).toBe("WRITES_DISABLED");
		});

		test("still serves reads", async () => {
			const res = await supertest(appWith()).get(
				`/api/files/content?repo=${repoRef}&path=notes.txt`,
			);
			expect(res.status).toBe(200);
			expect(res.text).toBe("one\nTWO\n");
		});

		test("lets every gated endpoint through when writes are allowed", async () => {
			const app = appWith({ allowWrites: true });
			const { mtimeMs } = await readNotes();

			const put = await supertest(app)
				.put(`/api/files/content?repo=${repoRef}&path=notes.txt`)
				.send({ content: "one\nTWO\nthree\n", expectedMtimeMs: mtimeMs });
			expect(put.status).toBe(200);

			const stage = await supertest(app)
				.post(`/api/git/stage?repo=${repoRef}`)
				.set(tailnetHeaders("you@example.com"))
				.send({ path: "notes.txt" });
			expect(stage.status).toBe(200);

			const unstage = await supertest(app)
				.post(`/api/git/unstage?repo=${repoRef}`)
				.send({ path: "staged.txt" });
			expect(unstage.status).toBe(200);
			expect(git("diff --cached --name-only").trim()).toBe("notes.txt");
		});
	});
});
