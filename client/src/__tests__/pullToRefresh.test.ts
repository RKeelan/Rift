import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	attachPullToRefresh,
	classifyPull,
	PULL_DRAG_RATE,
	PULL_SLOP,
	PULL_THRESHOLD,
	pullArmed,
	type PullToRefresh,
	pullTravel,
	SETTLE_MS,
} from "../components/pullToRefresh.ts";

// The finger travel at which a release refreshes.
const ARMED = PULL_THRESHOLD / PULL_DRAG_RATE;

describe("pullTravel", () => {
	test("follows the finger at the drag rate up to the threshold", () => {
		expect(pullTravel(-10)).toBe(0);
		expect(pullTravel(0)).toBe(0);
		expect(pullTravel(40)).toBe(40 * PULL_DRAG_RATE);
		expect(pullTravel(ARMED)).toBe(PULL_THRESHOLD);
	});

	test("slows past the threshold, and stops at twice it", () => {
		const past = pullTravel(ARMED + 40) - pullTravel(ARMED);
		expect(past).toBeGreaterThan(0);
		expect(past).toBeLessThan(40 * PULL_DRAG_RATE);
		expect(pullTravel(ARMED * 10)).toBe(pullTravel(ARMED * 3));
		expect(pullTravel(ARMED * 10)).toBe(PULL_THRESHOLD * 2);
	});
});

test("pullArmed holds from the threshold on", () => {
	expect(pullArmed(ARMED - 1)).toBe(false);
	expect(pullArmed(ARMED)).toBe(true);
});

test("classifyPull waits out the slop, then takes a mostly downward move as a pull", () => {
	expect(classifyPull(0, PULL_SLOP - 1)).toBeNull();
	expect(classifyPull(2, PULL_SLOP)).toBe("pull");
	expect(classifyPull(0, -PULL_SLOP)).toBe("other");
	expect(classifyPull(PULL_SLOP, PULL_SLOP)).toBe("other");
	expect(classifyPull(-PULL_SLOP, 2)).toBe("other");
});

describe("attachPullToRefresh", () => {
	let root: HTMLElement;
	let scroller: HTMLElement;
	let line: HTMLElement;
	let outside: HTMLElement;
	let indicator: HTMLElement;
	let pull: PullToRefresh;
	let canStart: boolean;
	let refreshes: number;
	let refreshStarts: boolean;

	beforeEach(() => {
		root = document.createElement("div");
		scroller = document.createElement("div");
		line = document.createElement("div");
		outside = document.createElement("div");
		indicator = document.createElement("div");
		scroller.append(line);
		root.append(indicator, scroller, outside);
		document.body.append(root);
		canStart = true;
		refreshes = 0;
		refreshStarts = true;
		pull = attachPullToRefresh({
			root,
			indicator,
			scroller: () => scroller,
			canStart: () => canStart,
			refresh: () => {
				refreshes += 1;
				return refreshStarts;
			},
		});
	});

	afterEach(() => {
		pull.destroy();
		root.remove();
	});

	type Point = { x: number; y: number };

	function touch(target: Element, type: string, points: Point[], id = 0) {
		const event = new Event(type, { bubbles: true });
		const list = points.map((point, index) => ({
			identifier: id + index,
			clientX: point.x,
			clientY: point.y,
			target,
		}));
		Object.defineProperty(event, "touches", { value: list });
		target.dispatchEvent(event);
	}

	// A drag from y=100 by each of `moves` in turn, lifted at the end.
	function drag(target: Element, moves: number[], end = "touchend") {
		touch(target, "touchstart", [{ x: 50, y: 100 }]);
		for (const y of moves) touch(target, "touchmove", [{ x: 50, y: 100 + y }]);
		touch(target, end, []);
	}

	const travel = () =>
		Number(/translateY\((-?[\d.]+)px\)/.exec(indicator.style.transform)?.[1]);

	test("a pull past the threshold from the top refreshes, and the indicator spins until it is finished", async () => {
		touch(line, "touchstart", [{ x: 50, y: 100 }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP + 40 }]);
		expect(indicator.dataset.state).toBe("pulling");
		expect(travel()).toBe(pullTravel(40));

		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP + ARMED }]);
		expect(indicator.dataset.state).toBe("armed");
		touch(line, "touchend", []);

		expect(refreshes).toBe(1);
		expect(indicator.dataset.state).toBe("refreshing");
		expect(travel()).toBe(PULL_THRESHOLD);

		// A pull while it spins starts nothing.
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(1);

		pull.finish();
		expect(indicator.dataset.state).toBe("done");
		expect(indicator.style.opacity).toBe("0");
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 20));
		expect(indicator.dataset.state).toBe("hidden");

		drag(line, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(2);
	});

	test("a pull let go short of the threshold goes back without refreshing", () => {
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED - 1]);
		expect(refreshes).toBe(0);
		expect(indicator.dataset.state).toBe("hidden");
		expect(indicator.style.opacity).toBe("0");
	});

	test("a pull that goes back above where it started is over", () => {
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED, -1, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(0);
	});

	test("a cancelled touch does not refresh", () => {
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED], "touchcancel");
		expect(refreshes).toBe(0);
	});

	test("ignores a drag down when the text is scrolled", () => {
		Object.defineProperty(scroller, "scrollTop", { value: 30 });
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(0);
		expect(indicator.dataset.state).toBe("hidden");
	});

	test("ignores a drag that starts outside the scroller", () => {
		drag(outside, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(0);
	});

	test("ignores a drag that starts up or across", () => {
		drag(line, [-PULL_SLOP, ARMED * 2]);
		touch(line, "touchstart", [{ x: 50, y: 100 }]);
		touch(line, "touchmove", [{ x: 50 + PULL_SLOP * 2, y: 100 + PULL_SLOP }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + ARMED * 2 }]);
		touch(line, "touchend", []);
		expect(refreshes).toBe(0);
	});

	test("ignores a pull while a refresh could not start", () => {
		canStart = false;
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(0);
	});

	test("a second finger ends the pull", () => {
		touch(line, "touchstart", [{ x: 50, y: 100 }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP + ARMED }]);
		expect(indicator.dataset.state).toBe("armed");
		touch(line, "touchstart", [
			{ x: 50, y: 100 + PULL_SLOP + ARMED },
			{ x: 150, y: 100 },
		]);
		touch(line, "touchend", [{ x: 150, y: 100 }], 1);
		touch(line, "touchend", []);
		expect(refreshes).toBe(0);
	});

	test("a second finger outside the editor ends the pull", () => {
		const bar = document.createElement("div");
		document.body.append(bar);
		touch(line, "touchstart", [{ x: 50, y: 100 }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP }]);
		touch(line, "touchmove", [{ x: 50, y: 100 + PULL_SLOP + ARMED }]);
		expect(indicator.dataset.state).toBe("armed");
		touch(bar, "touchstart", [
			{ x: 50, y: 100 + PULL_SLOP + ARMED },
			{ x: 150, y: 600 },
		]);
		expect(indicator.dataset.state).toBe("hidden");
		touch(line, "touchend", []);
		expect(refreshes).toBe(0);
		bar.remove();
	});

	test("goes back when the refresh does not start, as when unsaved edits are kept", () => {
		refreshStarts = false;
		drag(line, [PULL_SLOP, PULL_SLOP + ARMED]);
		expect(refreshes).toBe(1);
		expect(indicator.dataset.state).toBe("hidden");
		pull.finish();
		expect(indicator.dataset.state).toBe("hidden");
	});
});
