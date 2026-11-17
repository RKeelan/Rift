import { describe, expect, test } from "bun:test";
import os from "node:os";
import supertest from "supertest";
import { type AppConfig, createApp } from "../app.js";

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
	return {
		port: 3000,
		roots: [{ label: "root", path: process.cwd() }],
		allowedLogins: [],
		allowWrites: false,
		...overrides,
	};
}

describe("GET /api/health", () => {
	test("returns 200 with status ok when no repo specified", async () => {
		const app = createApp(makeConfig());
		const response = await supertest(app).get("/api/health");
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ status: "ok", writesAllowed: false });
	});

	test("reports whether writes are allowed", async () => {
		const app = createApp(makeConfig({ allowWrites: true }));
		const response = await supertest(app).get("/api/health");
		expect(response.body.writesAllowed).toBe(true);
	});

	test("returns JSON content type", async () => {
		const app = createApp(makeConfig());
		const response = await supertest(app).get("/api/health");
		expect(response.headers["content-type"]).toMatch(/application\/json/);
	});

	test("returns 404 when repo does not exist", async () => {
		const app = createApp(
			makeConfig({ roots: [{ label: "root", path: os.tmpdir() }] }),
		);
		const response = await supertest(app).get(
			"/api/health?repo=root/rift-nonexistent-repo",
		);
		expect(response.status).toBe(404);
		expect(response.body.error.code).toBe("NOT_FOUND");
	});
});
