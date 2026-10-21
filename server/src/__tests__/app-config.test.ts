import { describe, expect, test } from "bun:test";
import path from "node:path";
import { inferReposRoot, labelRoots, parseReposRoot } from "../app.js";

describe("parseReposRoot", () => {
	test("splits on the platform delimiter", () => {
		const roots = parseReposRoot(["/a/src", "/b/notes"].join(path.delimiter));
		expect(roots).toEqual(["/a/src", "/b/notes"]);
	});

	test("ignores blank and whitespace-only entries", () => {
		const roots = parseReposRoot(
			`  /a/src ${path.delimiter}${path.delimiter}   ${path.delimiter}/b `,
		);
		expect(roots).toEqual(["/a/src", "/b"]);
	});

	test("returns a single root unchanged", () => {
		expect(parseReposRoot("/a/src")).toEqual(["/a/src"]);
	});
});

describe("labelRoots", () => {
	test("names each root after its final segment", () => {
		const roots = labelRoots([
			path.join(path.sep, "home", "r", "Src", "RKeelan"),
			path.join(path.sep, "home", "r", "OneDrive", "Notes"),
		]);
		expect(roots.map((root) => root.label)).toEqual(["RKeelan", "Notes"]);
	});

	test("grows colliding labels leftward until they differ", () => {
		const roots = labelRoots([
			path.join(path.sep, "home", "r", "work", "repos"),
			path.join(path.sep, "home", "r", "play", "repos"),
		]);
		expect(roots.map((root) => root.label)).toEqual([
			"work-repos",
			"play-repos",
		]);
	});

	test("keeps labels distinct when the same path is listed twice", () => {
		const roots = labelRoots([
			path.join(path.sep, "home", "r", "Src"),
			path.join(path.sep, "home", "r", "Src"),
		]);
		expect(new Set(roots.map((root) => root.label)).size).toBe(2);
	});

	test.if(process.platform === "win32")(
		"names a drive root after its letter",
		() => {
			expect(labelRoots(["O:\\"])[0].label).toBe("O");
		},
	);

	test.if(process.platform !== "win32")("names the POSIX root `root`", () => {
		expect(labelRoots(["/"])[0].label).toBe("root");
	});

	test("resolves each root to an absolute path", () => {
		for (const root of labelRoots(["."])) {
			expect(path.isAbsolute(root.path)).toBe(true);
		}
	});
});

describe("inferReposRoot", () => {
	test("infers a POSIX src directory", () => {
		const reposRoot = inferReposRoot(
			"/home/user/src/rkeelan/rift",
			"/home/user",
		);
		expect(reposRoot).toBe(path.posix.join("/home/user", "src"));
	});

	test("infers a Windows src directory", () => {
		const reposRoot = inferReposRoot(
			"C:\\Users\\User\\src\\rkeelan\\rift",
			"C:\\Users\\User",
		);
		expect(reposRoot).toBe(path.win32.join("C:\\Users\\User", "src"));
	});

	test("matches source directories case-insensitively", () => {
		const reposRoot = inferReposRoot(
			"/home/user/Source/rkeelan/rift",
			"/home/user",
		);
		expect(reposRoot).toBe(path.posix.join("/home/user", "Source"));
	});

	test("supports repos directories", () => {
		const reposRoot = inferReposRoot(
			"/home/user/work/repos/rkeelan/rift",
			"/home/user",
		);
		expect(reposRoot).toBe(path.posix.join("/home/user", "work", "repos"));
	});

	test("uses the first matching source directory name", () => {
		const reposRoot = inferReposRoot(
			"/home/user/src/archive/repos/rkeelan/rift",
			"/home/user",
		);
		expect(reposRoot).toBe(path.posix.join("/home/user", "src"));
	});

	test("returns null when cwd is outside home", () => {
		const reposRoot = inferReposRoot("/work/rift", "/home/user");
		expect(reposRoot).toBeNull();
	});

	test("returns null when cwd is the home directory", () => {
		const reposRoot = inferReposRoot("/home/user", "/home/user");
		expect(reposRoot).toBeNull();
	});
});

describe("parseReposRoot with labels", () => {
	test("reads a Label=path entry as a labelled root", () => {
		const roots = parseReposRoot(
			["/home/you/src/you", "Home=/home/you"].join(path.delimiter),
		);
		expect(roots).toEqual([
			"/home/you/src/you",
			{ label: "Home", path: "/home/you" },
		]);
	});

	test("trims whitespace around the label and the path", () => {
		expect(parseReposRoot("  Home = /home/you  ")).toEqual([
			{ label: "Home", path: "/home/you" },
		]);
	});

	test("reads Windows entries", () => {
		const roots = parseReposRoot(
			"C:\\Users\\you\\src\\you;Home=C:\\Users\\you;Notes=D:\\a=b",
			";",
		);
		expect(roots).toEqual([
			"C:\\Users\\you\\src\\you",
			{ label: "Home", path: "C:\\Users\\you" },
			{ label: "Notes", path: "D:\\a=b" },
		]);
	});

	test("reads POSIX entries", () => {
		const roots = parseReposRoot(
			"/home/you/src/you:Home=/home/you:Notes=/data/a=b",
			":",
		);
		expect(roots).toEqual([
			"/home/you/src/you",
			{ label: "Home", path: "/home/you" },
			{ label: "Notes", path: "/data/a=b" },
		]);
	});

	test("reads an entry as a path when a separator or colon precedes its =", () => {
		const paths = ["C:\\a=b", "C:/a=b", "C:a=b", "\\a=b", "./a=b"];
		expect(parseReposRoot(paths.join(";"), ";")).toEqual(paths);
		expect(parseReposRoot("/a=b:/data/x=1/y", ":")).toEqual([
			"/a=b",
			"/data/x=1/y",
		]);
	});

	test("refuses an entry with an empty label", () => {
		expect(() => parseReposRoot("=/home/you")).toThrow(/no label/);
		expect(() => parseReposRoot(" = /home/you")).toThrow(/no label/);
	});

	test("refuses a label with an empty path", () => {
		expect(() => parseReposRoot("Home=")).toThrow(/no path/);
		expect(() => parseReposRoot("Home =  ")).toThrow(/no path/);
	});

	test("refuses a label containing ..", () => {
		expect(() => parseReposRoot("..=/home/you")).toThrow(/"\.\."/);
		expect(() => parseReposRoot("a..b=/home/you")).toThrow(/"\.\."/);
	});
});

describe("labelRoots with given labels", () => {
	test("keeps a given label", () => {
		const home = path.join(path.sep, "home", "you");
		const roots = labelRoots([
			path.join(home, "src", "you"),
			{ label: "Home", path: home },
		]);
		expect(roots).toEqual([
			{ label: "you", path: path.resolve(home, "src", "you") },
			{ label: "Home", path: path.resolve(home) },
		]);
	});

	test("labels the other roots among themselves as it would without one", () => {
		const roots = labelRoots([
			path.join(path.sep, "home", "you", "work", "repos"),
			{ label: "Home", path: path.join(path.sep, "home", "you") },
			path.join(path.sep, "home", "you", "play", "repos"),
		]);
		expect(roots.map((root) => root.label)).toEqual([
			"work-repos",
			"Home",
			"play-repos",
		]);
	});

	test("grows a label that collides with a given one, which stays", () => {
		const roots = labelRoots([
			{ label: "you", path: path.join(path.sep, "home", "you") },
			path.join(path.sep, "home", "you", "src", "you"),
		]);
		expect(roots.map((root) => root.label)).toEqual(["you", "src-you"]);
	});

	test("suffixes a label that collides with a given one and cannot grow", () => {
		const fsRoot = path.parse(process.cwd()).root;
		const [{ label }] = labelRoots([fsRoot]);
		const roots = labelRoots([
			fsRoot,
			{ label, path: path.join(path.sep, "home", "you") },
			{ label: `${label}-2`, path: path.join(path.sep, "home", "example") },
		]);
		expect(roots.map((root) => root.label)).toEqual([
			`${label}-3`,
			label,
			`${label}-2`,
		]);
	});

	test("refuses two roots given the same label", () => {
		expect(() =>
			labelRoots([
				{ label: "Home", path: path.join(path.sep, "home", "you") },
				{ label: "Home", path: path.join(path.sep, "home", "example") },
			]),
		).toThrow(/"Home"/);
	});
});
