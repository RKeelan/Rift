import { Plus, X } from "lucide-react";
import { type MouseEvent, useLayoutEffect, useRef } from "react";
import { swallowPressInEditor } from "../onScreenKeyboard.ts";
import { splitRootLabel } from "../repoName.ts";
import { STRIP_DOUBLE_TAP_MS } from "./TextFileEditor.tsx";
import "./RepoStrip.css";

interface RepoStripProps {
	repos: string[];
	// The repo whose tab is on screen, or null on the dashboard.
	active: string | null;
	onSwitch: (repo: string) => void;
	onClose: (repo: string) => void;
	onAdd: () => void;
}

// Marks a control whose tap hides the editor, or may.
const LEAVES = "[data-leaves-tab]";

/**
 * A press on the strip while the editor has focus. A tap that hides the editor
 * takes focus from it, which lowers the on-screen keyboard, and focus goes
 * nowhere else, so nothing raises the keyboard on the tab it lands on. Any
 * other press, as on the active tab or between the tabs, is treated like one
 * on a control beside the editor, since Chrome on Android raises the keyboard
 * on any tap while the editor has focus.
 */
function handlePress(event: MouseEvent) {
	const focused = document.activeElement;
	if (!(focused instanceof HTMLElement) || !focused.closest(".cm-content")) {
		return;
	}
	if ((event.target as Element).closest(LEAVES)) {
		event.preventDefault();
		focused.blur();
	} else {
		swallowPressInEditor(
			{ hasFocus: true, contentDOM: focused },
			event.nativeEvent,
		);
	}
}

/**
 * What a tab shows of its repo's name: the name without its root, or the whole
 * name when another open repo in another root has the same one.
 */
function tabLabels(repos: string[]): Map<string, string> {
	const bare = repos.map((repo) => splitRootLabel(repo).repo);
	return new Map(
		repos.map((repo, index) => [
			repo,
			bare.indexOf(bare[index]) === bare.lastIndexOf(bare[index])
				? bare[index]
				: repo,
		]),
	);
}

/**
 * The strip above every screen, with a tab for each open repo. It stays where
 * it is whatever happens beneath it, the on-screen keyboard rising included,
 * and on the dashboard with no tab open, when + alone shows, greyed out since
 * it leads to the screen already showing. It scrolls sideways when the tabs
 * don't fit.
 */
export function RepoStrip({
	repos,
	active,
	onSwitch,
	onClose,
	onAdd,
}: RepoStripProps) {
	const scrollerRef = useRef<HTMLDivElement>(null);
	const activeRef = useRef<HTMLDivElement>(null);
	const labels = tabLabels(repos);
	// Closing a tab slides the next one under the finger, so the second tap of a
	// double tap would close or switch to a tab nobody chose. The strip's tabs
	// ignore taps until this time.
	const tapsIgnoredUntilRef = useRef(0);
	const tapsIgnored = () => performance.now() < tapsIgnoredUntilRef.current;
	const addDisabled = active === null;

	useLayoutEffect(() => {
		const scroller = scrollerRef.current;
		const tab = activeRef.current;
		if (!scroller || !tab || scroller.scrollWidth <= scroller.clientWidth) {
			return;
		}
		const left = tab.offsetLeft;
		if (left < scroller.scrollLeft) {
			scroller.scrollLeft = left;
		} else if (
			left + tab.offsetWidth >
			scroller.scrollLeft + scroller.clientWidth
		) {
			scroller.scrollLeft = left + tab.offsetWidth - scroller.clientWidth;
		}
		// eslint-disable-next-line react-hooks/exhaustive-effect-dependencies -- a new tab, or fewer, can move the active one
	}, [active, repos]);

	return (
		<nav
			className="repo-strip"
			aria-label="Open repositories"
			onMouseDown={handlePress}
		>
			<div className="repo-strip-tabs" ref={scrollerRef}>
				{repos.map((repo) => {
					const isActive = repo === active;
					return (
						<div
							key={repo}
							className={`repo-strip-tab${isActive ? " repo-strip-tab--active" : ""}`}
							ref={isActive ? activeRef : undefined}
						>
							<button
								type="button"
								className="repo-strip-name"
								title={repo}
								aria-current={isActive ? "page" : undefined}
								data-leaves-tab={isActive ? undefined : ""}
								onClick={() => {
									if (!tapsIgnored()) onSwitch(repo);
								}}
							>
								{labels.get(repo)}
							</button>
							<button
								type="button"
								className="repo-strip-close"
								aria-label={`Close ${repo}`}
								title={`Close ${repo}`}
								data-leaves-tab={isActive ? "" : undefined}
								onClick={() => {
									if (tapsIgnored()) return;
									tapsIgnoredUntilRef.current =
										performance.now() + STRIP_DOUBLE_TAP_MS;
									onClose(repo);
								}}
							>
								<X size={16} />
							</button>
						</div>
					);
				})}
			</div>
			<button
				type="button"
				className="repo-strip-add"
				aria-label="Open another repository"
				title="Open another repository"
				aria-disabled={addDisabled}
				data-leaves-tab=""
				onClick={() => {
					if (!addDisabled) onAdd();
				}}
			>
				<Plus size={20} />
			</button>
		</nav>
	);
}
