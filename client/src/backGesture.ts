import {
	createContext,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";

declare class CloseWatcher {
	onclose: ((event: Event) => void) | null;
	destroy(): void;
}

/**
 * Whether the app takes Android's Back gesture for itself, which it does with a
 * `CloseWatcher`: Chrome sends the gesture to the watcher in place of going
 * back. History entries can't do this, since Chrome's Back skips any entry a
 * page added with no tap since, so a relaunched app's would all be skipped.
 *
 * On a desktop, a close watcher hears Esc rather than the browser's Back, and
 * Esc in the editor must not leave the file. There, or with no `CloseWatcher`,
 * the browser's Back leaves the app, and the bar's arrow, the strip and Home
 * move around it.
 */
export function backGestureTaken(): boolean {
	return (
		typeof CloseWatcher === "function" && /Android/.test(navigator.userAgent)
	);
}

/**
 * Sends each Back gesture to `onBack` while `armed`, and leaves it to the
 * browser, which leaves the app, otherwise. A watcher hears one gesture, so the
 * next is armed before the gesture's handling ends: a second gesture hard on
 * the first must not find none and fall out of the app.
 */
export function useBackGesture(armed: boolean, onBack: () => void) {
	const onBackRef = useRef(onBack);
	useLayoutEffect(() => {
		onBackRef.current = onBack;
	}, [onBack]);
	const [gestures, setGestures] = useState(0);
	useLayoutEffect(() => {
		if (!armed || !backGestureTaken()) return;
		const watcher = new CloseWatcher();
		watcher.onclose = () => {
			flushSync(() => {
				onBackRef.current();
				setGestures((count) => count + 1);
			});
		};
		return () => watcher.destroy();
		// eslint-disable-next-line react-hooks/exhaustive-effect-dependencies -- each gesture uses up its watcher
	}, [armed, gestures]);
}

/** What a page has on top of it that Back should deal with first. */
type BackClaim = () => boolean;

export type BackClaims = Set<{ current: BackClaim }>;

/** The claims of the tab a page is in. */
export const BackClaimsContext = createContext<BackClaims | null>(null);

/** Asks a tab's claims, and says whether one of them took the gesture. */
export function claimBack(claims: BackClaims | undefined): boolean {
	return [...(claims ?? [])].some((claim) => claim.current());
}

/**
 * Lets a page take the Back gesture before it moves the tab, while its tab
 * shows. `claim` does what the gesture should do and returns true, or returns
 * false to let it go by.
 */
export function useBackClaim(claim: BackClaim) {
	const claims = useContext(BackClaimsContext);
	const claimRef = useRef(claim);
	useLayoutEffect(() => {
		claimRef.current = claim;
	});
	useLayoutEffect(() => {
		if (claims === null) return;
		claims.add(claimRef);
		return () => {
			claims.delete(claimRef);
		};
	}, [claims]);
}
