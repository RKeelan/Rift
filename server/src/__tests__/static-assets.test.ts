import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import supertest from "supertest";
import { createApp } from "../app.js";

const clientDist = path.resolve(import.meta.dirname, "../../../client/dist");
const app = createApp({
	port: 3000,
	roots: [{ label: "root", path: process.cwd() }],
	allowedLogins: [],
	allowWrites: false,
});

describe("static assets and SPA fallback", () => {
	test("returns 404, not index.html, for a missing asset", async () => {
		const response = await supertest(app).get("/assets/dist-missing123.js");
		expect(response.status).toBe(404);
		expect(response.headers["content-type"]).not.toMatch(/text\/html/);
	});

	test("returns 404 for a missing asset in a subdirectory", async () => {
		const response = await supertest(app).get("/assets/nested/missing.css");
		expect(response.status).toBe(404);
	});

	test.skipIf(!existsSync(path.join(clientDist, "index.html")))(
		"serves index.html for a client route",
		async () => {
			const response = await supertest(app).get("/files/some/route");
			expect(response.status).toBe(200);
			expect(response.headers["content-type"]).toMatch(/text\/html/);
		},
	);

	// Chrome runs a module script, a service worker or a script a worker
	// imports only when it is served with a JavaScript type, and applies a
	// stylesheet only when it is served as text/css.
	test.skipIf(!existsSync(path.join(clientDist, "assets")))(
		"serves built scripts and stylesheets with the types Chrome requires",
		async () => {
			const assets = readdirSync(path.join(clientDist, "assets"));
			const script = assets.find((name) => name.endsWith(".js"));
			const stylesheet = assets.find((name) => name.endsWith(".css"));
			expect(script).toBeDefined();
			expect(stylesheet).toBeDefined();
			const javascript = /^(text|application)\/javascript(;|$)/;
			const expected: [string, RegExp][] = [
				[`/assets/${script}`, javascript],
				["/sw.js", javascript],
				["/sw-api.js", javascript],
				[`/assets/${stylesheet}`, /^text\/css(;|$)/],
			];
			for (const [url, type] of expected) {
				const response = await supertest(app).get(url);
				expect(response.status).toBe(200);
				expect(response.headers["content-type"]).toMatch(type);
			}
		},
	);
});
