/**
 * Pull to refresh, as Android's SwipeRefreshLayout does it: a finger that
 * starts on the editor's text while it is scrolled to the top and moves down
 * pulls a circular indicator down over the text. Let go past the threshold,
 * and the indicator spins until the reload it starts has answered; let go
 * short of it, and the indicator goes back.
 *
 * The indicator floats over the editor and moves by transform alone, so
 * nothing else on screen moves or changes size. The touch listeners are
 * passive and never cancel a touch, so scrolling, selection and taps work as
 * they would without them; the scroller's `overscroll-behavior` keeps the pull
 * from scrolling anything else, or starting Chrome's own pull to refresh.
 */

/** The share of the finger's travel that the indicator follows. */
export const PULL_DRAG_RATE = 0.5;
/** How far the indicator travels before a release refreshes. */
export const PULL_THRESHOLD = 64;
/** How far the finger moves before the touch counts as a pull or not. */
export const PULL_SLOP = 8;
/** The indicator's diameter, which it starts hidden above the top by. */
export const INDICATOR_SIZE = 40;
/** How long the indicator takes to settle, or to go. */
export const SETTLE_MS = 200;

/**
 * How far below its hidden position the indicator sits when the finger has
 * moved `distance` past the slop. It follows the finger at the drag rate up to
 * the threshold, and past it moves ever more slowly, to at most twice the
 * threshold. This is SwipeRefreshLayout's curve.
 */
export function pullTravel(distance: number): number {
	if (distance <= 0) return 0;
	const overscroll = distance * PULL_DRAG_RATE;
	const dragPercent = Math.min(1, overscroll / PULL_THRESHOLD);
	const extra = overscroll - PULL_THRESHOLD;
	const tension =
		Math.max(0, Math.min(extra, PULL_THRESHOLD * 2)) / PULL_THRESHOLD;
	const tensionPercent = (tension / 4 - (tension / 4) ** 2) * 2;
	return PULL_THRESHOLD * dragPercent + PULL_THRESHOLD * tensionPercent * 2;
}

/** Whether letting go after the finger has moved `distance` refreshes. */
export function pullArmed(distance: number): boolean {
	return distance * PULL_DRAG_RATE >= PULL_THRESHOLD;
}

/**
 * Whether a touch that has moved `dx` across and `dy` down since it started
 * is a pull, is not one, or cannot be told yet.
 */
export function classifyPull(dx: number, dy: number): "pull" | "other" | null {
	if (Math.hypot(dx, dy) < PULL_SLOP) return null;
	return dy > Math.abs(dx) ? "pull" : "other";
}

export interface PullToRefreshOptions {
	/** Where a pull's touches are listened for. */
	root: HTMLElement;
	/** The indicator, which this moves and styles. */
	indicator: HTMLElement;
	/** The scroller a pull has to start in, at the top. */
	scroller: () => HTMLElement | null;
	/** Whether a refresh could start now. */
	canStart: () => boolean;
	/** Starts a refresh, and says whether it did. */
	refresh: () => boolean;
}

export interface PullToRefresh {
	/** Says the refresh under way has answered, which sends the indicator off. */
	finish(): void;
	destroy(): void;
}

type Phase = "idle" | "tracking" | "pulling" | "refreshing" | "leaving";

export function attachPullToRefresh(
	options: PullToRefreshOptions,
): PullToRefresh {
	const { root, indicator } = options;
	let phase: Phase = "idle";
	let touchId = -1;
	let startX = 0;
	let startY = 0;
	let distance = 0;
	let leaveTimer: ReturnType<typeof setTimeout> | undefined;

	const show = (travel: number, armed: boolean) => {
		indicator.dataset.state = armed ? "armed" : "pulling";
		indicator.style.transition = "none";
		// The arc fills as the pull nears the threshold, and turns with it.
		const progress = Math.min(1, travel / PULL_THRESHOLD);
		indicator.style.setProperty("--pull-progress", String(progress));
		indicator.style.opacity = String(Math.min(1, 0.3 + progress));
		indicator.style.transform = `translateY(${travel}px) rotate(${travel * 3}deg)`;
	};

	const settle = (state: "refreshing" | "hidden") => {
		indicator.dataset.state = state;
		indicator.style.transition = `transform ${SETTLE_MS}ms ease-out, opacity ${SETTLE_MS}ms ease-out`;
		if (state === "refreshing") {
			indicator.style.opacity = "1";
			indicator.style.transform = `translateY(${PULL_THRESHOLD}px)`;
		} else {
			indicator.style.opacity = "0";
			indicator.style.transform = "translateY(0px)";
		}
	};

	// Sends the indicator off: up, from a pull let go short of the threshold,
	// or, from a refresh, shrinking where it spun, as Android's does.
	const leave = (fromRefresh: boolean) => {
		phase = "leaving";
		if (fromRefresh) {
			indicator.dataset.state = "done";
			indicator.style.transition = `transform ${SETTLE_MS}ms ease-in, opacity ${SETTLE_MS}ms ease-in`;
			indicator.style.opacity = "0";
			indicator.style.transform = `translateY(${PULL_THRESHOLD}px) scale(0)`;
		} else {
			settle("hidden");
		}
		clearTimeout(leaveTimer);
		leaveTimer = setTimeout(() => {
			phase = "idle";
			indicator.dataset.state = "hidden";
			indicator.style.transition = "none";
			indicator.style.transform = "translateY(0px)";
		}, SETTLE_MS);
	};

	const find = (list: TouchList) => {
		for (let i = 0; i < list.length; i++) {
			if (list[i].identifier === touchId) return list[i];
		}
		return null;
	};

	const atTop = (scroller: HTMLElement) => scroller.scrollTop <= 0;

	// A second finger is a pinch or something else, never a pull.
	const endForSecondFinger = () => {
		if (phase === "pulling") leave(false);
		else phase = "idle";
	};

	const onTouchStart = (event: TouchEvent) => {
		if (phase === "tracking" || phase === "pulling") {
			endForSecondFinger();
			return;
		}
		if (phase !== "idle" || event.touches.length !== 1) return;
		const scroller = options.scroller();
		if (
			!scroller ||
			!(event.target instanceof Node) ||
			!scroller.contains(event.target) ||
			!atTop(scroller) ||
			!options.canStart()
		) {
			return;
		}
		const touch = event.touches[0];
		touchId = touch.identifier;
		startX = touch.clientX;
		startY = touch.clientY;
		phase = "tracking";
	};

	const onTouchMove = (event: TouchEvent) => {
		if (phase !== "tracking" && phase !== "pulling") return;
		const touch = find(event.touches);
		if (!touch) return;
		if (phase === "tracking") {
			const kind = classifyPull(touch.clientX - startX, touch.clientY - startY);
			if (kind === null) return;
			const scroller = options.scroller();
			if (kind === "other" || !scroller || !atTop(scroller)) {
				phase = "idle";
				return;
			}
			// The pull is measured from where it was recognised, so the
			// indicator starts from nothing.
			startY = touch.clientY;
			phase = "pulling";
		}
		distance = touch.clientY - startY;
		if (distance < 0) {
			// Back above where it started, the finger scrolls the text again, so
			// the pull is over.
			leave(false);
			return;
		}
		show(pullTravel(distance), pullArmed(distance));
	};

	const onTouchEnd = (event: TouchEvent) => {
		if (phase === "tracking") {
			if (!find(event.touches)) phase = "idle";
			return;
		}
		if (phase !== "pulling" || find(event.touches)) return;
		if (event.type === "touchend" && pullArmed(distance)) {
			phase = "refreshing";
			settle("refreshing");
			if (!options.refresh()) leave(false);
			return;
		}
		leave(false);
	};

	// The second finger can land anywhere on the page, such as on the bar
	// below the editor. One that lands in the editor is taken above.
	const onPageTouchStart = (event: TouchEvent) => {
		if (event.target instanceof Node && root.contains(event.target)) return;
		if (phase === "tracking" || phase === "pulling") endForSecondFinger();
	};

	const page = root.ownerDocument;
	const passive = { passive: true } as const;
	page.addEventListener("touchstart", onPageTouchStart, passive);
	root.addEventListener("touchstart", onTouchStart, passive);
	root.addEventListener("touchmove", onTouchMove, passive);
	root.addEventListener("touchend", onTouchEnd, passive);
	root.addEventListener("touchcancel", onTouchEnd, passive);
	indicator.dataset.state = "hidden";

	return {
		finish() {
			if (phase === "refreshing") leave(true);
		},
		destroy() {
			clearTimeout(leaveTimer);
			page.removeEventListener("touchstart", onPageTouchStart);
			root.removeEventListener("touchstart", onTouchStart);
			root.removeEventListener("touchmove", onTouchMove);
			root.removeEventListener("touchend", onTouchEnd);
			root.removeEventListener("touchcancel", onTouchEnd);
		},
	};
}
