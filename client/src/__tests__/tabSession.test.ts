import { describe, expect, test } from "bun:test";
import {
	activate,
	canGoBack,
	closeTab,
	goBack,
	moveTab,
	NEW_TAB_LOCATION as LIST,
	parseLocations,
	sameLocation,
	type TabLocation,
	type TabSession,
	toDashboard,
} from "../tabSession.ts";

const at = (pathname: string, search = ""): TabLocation => ({
	pathname,
	search,
	hash: "",
});
const FILE = at("/files", "?path=a.md&staged=false");
const HISTORY = at("/history");

function session(overrides: Partial<TabSession> = {}): TabSession {
	return {
		active: "a",
		open: ["a", "b"],
		locations: { a: FILE, b: LIST },
		returnTo: null,
		...overrides,
	};
}

describe("goBack", () => {
	test("goes from a file to the list, to the dashboard, then has nowhere", () => {
		let state = session();
		state = goBack(state);
		expect(state.locations.a).toEqual(LIST);
		expect(state.active).toBe("a");
		state = goBack(state);
		expect(state.active).toBeNull();
		expect(canGoBack(state)).toBe(false);
		expect(goBack(state)).toBe(state);
	});

	test("goes from History to the list", () => {
		const state = goBack(session({ locations: { a: HISTORY, b: LIST } }));
		expect(state.locations.a).toEqual(LIST);
		expect(state.active).toBe("a");
	});

	test("takes the list at its path with a slash or in any case", () => {
		const state = goBack(session({ locations: { a: at("/FILES/"), b: LIST } }));
		expect(state.active).toBeNull();
	});

	test("leaves the other tabs alone", () => {
		const before = session({ locations: { a: FILE, b: HISTORY } });
		expect(goBack(before).locations.b).toBe(HISTORY);
	});

	test("returns from a dashboard that + or Home went to", () => {
		let state = toDashboard(session());
		expect(state.returnTo).toBe("a");
		expect(canGoBack(state)).toBe(true);
		state = goBack(state);
		expect(state.active).toBe("a");
		expect(state.returnTo).toBeNull();
		expect(state.locations.a).toEqual(FILE);
	});

	test("toggling moves no tab", () => {
		let state = session();
		for (const repo of ["b", "a", "b", "a"]) state = activate(state, repo);
		expect(state.locations.a).toEqual(FILE);
		expect(state.locations.b).toEqual(LIST);
	});
});

describe("activate", () => {
	test("a new repo opens on Files", () => {
		const state = activate(session(), "c");
		expect(state.open).toEqual(["a", "b", "c"]);
		expect(state.locations.c).toEqual(LIST);
	});

	test("an open repo keeps its place, and a return to elsewhere is forgotten", () => {
		const state = activate(toDashboard(session()), "b");
		expect(state.active).toBe("b");
		expect(state.returnTo).toBeNull();
	});
});

describe("closeTab", () => {
	test("shows the neighbour where it was, forgetting the closed tab's place", () => {
		const state = closeTab(session(), "a");
		expect(state.active).toBe("b");
		expect(state.locations.a).toBeUndefined();
	});

	test("the last goes to the dashboard, where Back has nowhere", () => {
		const state = closeTab(session({ open: ["a"] }), "a");
		expect(state.active).toBeNull();
		expect(canGoBack(state)).toBe(false);
	});

	test("forgets a return to it", () => {
		const state = closeTab(toDashboard(session()), "a");
		expect(state.returnTo).toBeNull();
		expect(canGoBack(state)).toBe(false);
	});
});

describe("moveTab", () => {
	test("moves a hidden tab alone", () => {
		const state = moveTab(session(), "b", HISTORY);
		expect(state.locations.b).toEqual(HISTORY);
		expect(state.active).toBe("a");
		expect(state.locations.a).toEqual(FILE);
	});

	test("a move to where the tab is changes nothing", () => {
		const before = session();
		expect(moveTab(before, "a", FILE)).toBe(before);
		expect(sameLocation(at("/FILES/"), LIST)).toBe(true);
	});

	test("a repo with no tab goes nowhere", () => {
		const before = session();
		expect(moveTab(before, "gone", HISTORY)).toBe(before);
	});
});

describe("parseLocations", () => {
	test("keeps good locations", () => {
		expect(parseLocations(JSON.stringify({ a: FILE }))).toEqual({ a: FILE });
	});

	test("drops bad ones", () => {
		expect(
			parseLocations(
				JSON.stringify({
					a: { pathname: "/" },
					b: at("//example.com/x"),
					c: at("files"),
					d: "no",
					e: LIST,
				}),
			),
		).toEqual({ e: LIST });
		expect(parseLocations("not json")).toEqual({});
	});
});
