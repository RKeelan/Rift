import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import {
	readString,
	readStringArray,
	writeString,
	writeStringArray,
} from "../storage.ts";
import {
	activate,
	canGoBack as backHasSomewhere,
	closeTab,
	goBack as back,
	moveTab as move,
	NEW_TAB_LOCATION,
	parseLocations,
	type TabLocation,
	type TabSession,
	toDashboard,
} from "../tabSession.ts";

interface SessionContextValue {
	// The repo this part of the page belongs to. Inside a repo's tab that is
	// the tab's repo, and elsewhere the repo whose tab is on screen, if any.
	repoName: string | null;
	// The repos with a tab, in the order the strip shows them.
	openRepos: string[];
	recentRepos: string[];
	// Whether Back has anything to do, short of leaving the app.
	canGoBack: boolean;
	goBack: () => void;
	// Opens a repo's tab, if it has none, and shows it, as a pick from the
	// dashboard does, recording it among the recents.
	selectRepo: (repoName: string) => void;
	// As selectRepo, for a tap on a repo's tab.
	activateRepo: (repoName: string) => void;
	// Goes to the dashboard, from which Back returns. The tabs stay open.
	clearRepo: () => void;
	// Closes a repo's tab and forgets where it has been.
	closeRepo: (repoName: string) => void;
}

interface TabLocationsContextValue {
	tabLocations: Record<string, TabLocation>;
	moveTab: (repoName: string, location: TabLocation) => void;
}

const SessionContext = createContext<SessionContextValue | undefined>(
	undefined,
);
const TabLocationsContext = createContext<TabLocationsContextValue | undefined>(
	undefined,
);

// The repo whose tab shows. A stored repo with no tab, as it can be from before
// tabs or from a script that sets only this key, joins the open ones.
const STORAGE_KEY = "rift:selected-repo";
const RECENTS_KEY = "rift:recent-repos";
const OPEN_REPOS_KEY = "rift:open-repos";
const TAB_LOCATIONS_KEY = "rift:tab-locations";

// The dashboard shows five recents before offering the rest, so keeping ten
// leaves something behind the toggle without letting the list grow unbounded.
const MAX_RECENTS = 10;

function readSession(): TabSession {
	const active = readString(STORAGE_KEY) || null;
	const stored = [...new Set(readStringArray(OPEN_REPOS_KEY))].filter(Boolean);
	const open =
		active !== null && !stored.includes(active) ? [...stored, active] : stored;
	const parsed = parseLocations(readString(TAB_LOCATIONS_KEY));
	const locations = Object.fromEntries(
		open.map((repo) => [repo, parsed[repo] ?? NEW_TAB_LOCATION]),
	);
	return { active, open, locations, returnTo: null };
}

export function SessionProvider({ children }: { children: ReactNode }) {
	const [session, setSession] = useState<TabSession>(readSession);
	const [recentRepos, setRecentRepos] = useState<string[]>(() =>
		readStringArray(RECENTS_KEY),
	);
	const { active, open, locations } = session;

	useEffect(() => {
		writeStringArray(RECENTS_KEY, recentRepos);
	}, [recentRepos]);

	useEffect(() => {
		writeString(STORAGE_KEY, active ?? "");
	}, [active]);

	useEffect(() => {
		writeStringArray(OPEN_REPOS_KEY, open);
	}, [open]);

	useEffect(() => {
		writeString(TAB_LOCATIONS_KEY, JSON.stringify(locations));
	}, [locations]);

	// Every callback keeps a stable identity, so an effect may depend on one
	// without the state it updates feeding back into it.
	const activateRepo = useCallback((repo: string) => {
		setSession((current) => activate(current, repo));
	}, []);

	const selectRepo = useCallback((repo: string) => {
		setSession((current) => activate(current, repo));
		setRecentRepos((previous) => {
			if (previous[0] === repo) return previous;
			return [repo, ...previous.filter((name) => name !== repo)].slice(
				0,
				MAX_RECENTS,
			);
		});
	}, []);

	// Recents outlive the selection: leaving a repo is not forgetting it.
	const clearRepo = useCallback(() => setSession(toDashboard), []);

	const closeRepo = useCallback((repo: string) => {
		setSession((current) => closeTab(current, repo));
	}, []);

	const goBack = useCallback(() => setSession(back), []);

	const moveTab = useCallback((repo: string, location: TabLocation) => {
		setSession((current) => move(current, repo, location));
	}, []);

	const canGoBack = backHasSomewhere(session);
	const value = useMemo<SessionContextValue>(
		() => ({
			repoName: active,
			openRepos: open,
			recentRepos,
			canGoBack,
			goBack,
			selectRepo,
			activateRepo,
			clearRepo,
			closeRepo,
		}),
		[
			active,
			open,
			recentRepos,
			canGoBack,
			goBack,
			selectRepo,
			activateRepo,
			clearRepo,
			closeRepo,
		],
	);
	const tabLocations = useMemo<TabLocationsContextValue>(
		() => ({ tabLocations: locations, moveTab }),
		[locations, moveTab],
	);

	return (
		<SessionContext.Provider value={value}>
			<TabLocationsContext.Provider value={tabLocations}>
				{children}
			</TabLocationsContext.Provider>
		</SessionContext.Provider>
	);
}

export function useSession() {
	const context = useContext(SessionContext);
	if (!context) {
		throw new Error("useSession must be used within a SessionProvider");
	}
	return context;
}

export function useTabLocations() {
	const context = useContext(TabLocationsContext);
	if (!context) {
		throw new Error("useTabLocations must be used within a SessionProvider");
	}
	return context;
}

/**
 * Names a repo's tab as the session for everything inside it, which then reads
 * that repo whichever tab is on screen. The value changes neither with the
 * active tab nor with where any tab is, so a switch of tabs renders nothing
 * inside them on its account.
 */
export function RepoSessionProvider({
	repoName,
	children,
}: {
	repoName: string;
	children: ReactNode;
}) {
	const session = useSession();
	const {
		openRepos,
		recentRepos,
		goBack,
		selectRepo,
		activateRepo,
		clearRepo,
		closeRepo,
	} = session;
	const value = useMemo<SessionContextValue>(
		() => ({
			repoName,
			openRepos,
			recentRepos,
			canGoBack: true,
			goBack,
			selectRepo,
			activateRepo,
			clearRepo,
			closeRepo,
		}),
		[
			repoName,
			openRepos,
			recentRepos,
			goBack,
			selectRepo,
			activateRepo,
			clearRepo,
			closeRepo,
		],
	);
	return (
		<SessionContext.Provider value={value}>{children}</SessionContext.Provider>
	);
}
