import { describe, expect, test } from "bun:test";
import { type PathName, scrubMessage } from "../failure.js";

describe("scrubMessage", () => {
	const names: PathName[] = [
		{ path: "C:\\repos\\example", name: "example", relative: true },
		{ path: "C:\\repos", name: "Work" },
		{ path: "C:\\home\\kim", name: "~" },
	];
	const scrub = (message: string) => scrubMessage(message, names, "win32");

	test("makes a path in the repository relative to it, whatever its separators or case", () => {
		for (const lock of [
			"C:/repos/example/.git/index.lock",
			"C:\\repos\\example\\.git/index.lock",
			"c:\\REPOS/Example/.git/index.lock",
		]) {
			expect(
				scrub(`fatal: Unable to create '${lock}': File exists.\n\nAnother`),
			).toBe(
				"fatal: Unable to create '.git/index.lock': File exists.\n\nAnother",
			);
		}
	});

	test("gives the repository itself its name", () => {
		expect(scrub("outside repository at 'C:/repos/example'")).toBe(
			"outside repository at 'example'",
		);
		expect(scrub("see (C:/repos/example/)")).toBe("see (example/)");
		expect(scrub("in C:\\repos\\example.")).toBe("in example.");
	});

	test("starts a path in a root with its label, and one at home with ~", () => {
		expect(scrub("'C:/repos/example-2/.git/index.lock'")).toBe(
			"'Work/example-2/.git/index.lock'",
		);
		expect(scrub("'C:/repos/example.git/config'")).toBe(
			"'Work/example.git/config'",
		);
		expect(scrub("unable to access 'C:\\home\\kim/.config/git/ignore'")).toBe(
			"unable to access '~/.config/git/ignore'",
		);
	});

	test("leaves a message that names none of the paths alone", () => {
		for (const message of [
			"fatal: pathspec 'nope.txt' did not match any files",
			"error: patch failed: kim/repos/example.md:3",
		]) {
			expect(scrub(message)).toBe(message);
		}
	});

	test("matches case on Linux, and passes over the file system's root", () => {
		const posix: PathName[] = [
			{ path: "/home/kim/example", name: "example", relative: true },
			{ path: "/", name: "~" },
		];
		const message =
			"'/home/kim/example/.git/index.lock', '/HOME/kim/example/a' and 'b/home/kim/example/c'";

		expect(scrubMessage(message, posix, "linux")).toBe(
			"'.git/index.lock', '/HOME/kim/example/a' and 'b/home/kim/example/c'",
		);
	});
});
