import { describe, expect, test } from "bun:test";
import { SECURITY_HEADERS } from "shared";
import { foldHeadersIntoRevision } from "../pageRevision.ts";

const MANIFEST = [
	{ url: "index.html", revision: "0123456789abcdef", size: 1 },
	{ url: "sw-api.js", revision: "fedcba9876543210", size: 1 },
	{ url: "assets/index-abc123.js", revision: null, size: 1 },
];

async function revise(headers: Readonly<Record<string, string>>) {
	const result = await foldHeadersIntoRevision(
		"index.html",
		headers,
	)(structuredClone(MANIFEST));
	return result.manifest;
}

async function pageRevision(headers: Readonly<Record<string, string>>) {
	const manifest = await revise(headers);
	return manifest.find((entry) => entry.url === "index.html")?.revision;
}

describe("foldHeadersIntoRevision", () => {
	test("revises the page and leaves every other entry alone", async () => {
		const manifest = await revise(SECURITY_HEADERS);
		expect(manifest.map((entry) => entry.url)).toEqual(
			MANIFEST.map((entry) => entry.url),
		);
		expect(manifest[0].revision).toMatch(/^[0-9a-f]{32}$/);
		expect(manifest[0].revision).not.toBe(MANIFEST[0].revision);
		expect(manifest.slice(1)).toEqual(MANIFEST.slice(1));
	});

	test("gives the same headers the same revision", async () => {
		expect(await pageRevision(SECURITY_HEADERS)).toBe(
			await pageRevision({ ...SECURITY_HEADERS }),
		);
	});

	test("changes the revision when a header's value changes", async () => {
		for (const name of Object.keys(SECURITY_HEADERS)) {
			expect(
				await pageRevision({ ...SECURITY_HEADERS, [name]: "changed" }),
			).not.toBe(await pageRevision(SECURITY_HEADERS));
		}
	});

	test("changes the revision when a header is added or removed", async () => {
		const { "X-Frame-Options": _, ...withoutOne } = SECURITY_HEADERS;
		const revision = await pageRevision(SECURITY_HEADERS);
		expect(await pageRevision(withoutOne)).not.toBe(revision);
		expect(
			await pageRevision({ ...SECURITY_HEADERS, "X-Extra": "1" }),
		).not.toBe(revision);
	});

	test("changes the revision when the page's content changes", async () => {
		const transform = foldHeadersIntoRevision("index.html", SECURITY_HEADERS);
		const changed = structuredClone(MANIFEST);
		changed[0].revision = "1123456789abcdef";
		const before = await transform(structuredClone(MANIFEST));
		const after = await transform(changed);
		expect(after.manifest[0].revision).not.toBe(before.manifest[0].revision);
	});

	test("fails the build when the page is missing", () => {
		expect(() =>
			foldHeadersIntoRevision(
				"missing.html",
				SECURITY_HEADERS,
			)(structuredClone(MANIFEST)),
		).toThrow("missing.html");
	});
});
