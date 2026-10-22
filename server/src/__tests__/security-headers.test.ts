import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { SECURITY_HEADERS } from "shared";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";

const clientDist = path.resolve(import.meta.dirname, "../../../client/dist");
const built = existsSync(path.join(clientDist, "index.html"));
const TAILNET_HOST = "machine.example-tailnet.ts.net";

function appWith(overrides: Partial<AppConfig> = {}) {
	return createApp({
		port: 3000,
		roots: [{ label: "root", path: process.cwd() }],
		allowedLogins: ["you@example.com"],
		allowedHosts: [TAILNET_HOST],
		allowWrites: false,
		...overrides,
	});
}

function expectSecurityHeaders(response: { headers: Record<string, string> }) {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
		expect(response.headers[name.toLowerCase()]).toBe(value);
	}
	expect(response.headers["x-powered-by"]).toBeUndefined();
}

describe("security headers", () => {
	test("the shared set forbids framing and sniffing, and sends no Referer", () => {
		expect(SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
		expect(SECURITY_HEADERS["Content-Security-Policy"]).toInclude(
			"frame-ancestors 'none'",
		);
		expect(SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
		expect(SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
	});

	test("an API response carries them", async () => {
		const response = await supertest(appWith()).get("/api/health");
		expect(response.status).toBe(200);
		expectSecurityHeaders(response);
	});

	test("an API error carries them", async () => {
		const response = await supertest(appWith()).get("/api/nothing-here");
		expect(response.status).toBe(404);
		expectSecurityHeaders(response);
	});

	test("a request refused by the Host check carries them", async () => {
		const response = await supertest(appWith())
			.get("/")
			.set("host", "evil.example:13000");
		expect(response.status).toBe(403);
		expect(response.body.error.code).toBe("ACCESS_DENIED");
		expectSecurityHeaders(response);
	});

	test("a request refused by the identity gate carries them", async () => {
		const response = await supertest(appWith()).get("/").set({
			host: TAILNET_HOST,
			"tailscale-user-login": "someone@example.com",
			"x-forwarded-for": "100.64.0.2",
		});
		expect(response.status).toBe(403);
		expect(response.body.error.code).toBe("ACCESS_DENIED");
		expectSecurityHeaders(response);
	});

	test("a request refused by the write gate carries them", async () => {
		const response = await supertest(appWith())
			.put("/api/files/content?repo=root/x&path=a.txt")
			.send({});
		expect(response.status).toBe(403);
		expect(response.body.error.code).toBe("WRITES_DISABLED");
		expectSecurityHeaders(response);
	});

	test("Express's own 404 carries them", async () => {
		const response = await supertest(appWith({ allowWrites: true })).post(
			"/nothing-here",
		);
		expect(response.status).toBe(404);
		expectSecurityHeaders(response);
	});

	test("a missing asset carries them", async () => {
		const response = await supertest(appWith()).get("/assets/missing.js");
		expect(response.status).toBe(404);
		expectSecurityHeaders(response);
	});

	test.skipIf(!built)("index.html carries them", async () => {
		for (const url of ["/", "/index.html", "/files/some/route"]) {
			const response = await supertest(appWith()).get(url);
			expect(response.status).toBe(200);
			expect(response.headers["content-type"]).toMatch(/^text\/html/);
			expectSecurityHeaders(response);
		}
	});

	test.skipIf(!built)(
		"a built asset, the service worker and the manifest carry them",
		async () => {
			const script = readdirSync(path.join(clientDist, "assets")).find((name) =>
				name.endsWith(".js"),
			);
			expect(script).toBeDefined();
			for (const url of [
				`/assets/${script}`,
				"/sw.js",
				"/manifest.webmanifest",
			]) {
				const response = await supertest(appWith()).get(url);
				expect(response.status).toBe(200);
				expectSecurityHeaders(response);
			}
		},
	);

	test.skipIf(!built)("a directory redirect carries them", async () => {
		const response = await supertest(appWith()).get("/assets");
		expect(response.status).toBe(301);
		expectSecurityHeaders(response);
	});
});
