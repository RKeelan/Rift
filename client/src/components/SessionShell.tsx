import {
	memo,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	matchPath,
	Navigate,
	NavigationType,
	type Navigator,
	parsePath,
	Route,
	Router,
	Routes,
	type To,
	UNSAFE_LocationContext,
	UNSAFE_NavigationContext,
	UNSAFE_RouteContext,
	useLocation,
	useMatch,
} from "react-router-dom";
import {
	type BackClaims,
	BackClaimsContext,
	claimBack,
	useBackGesture,
} from "../backGesture.ts";
import {
	RepoSessionProvider,
	useSession,
	useTabLocations,
} from "../contexts/SessionContext.tsx";
import { useGitRepo } from "../hooks/useGitRepo.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { FilesPage } from "../pages/FilesPage.tsx";
import { HistoryPage } from "../pages/HistoryPage.tsx";
import {
	DASHBOARD_LOCATION,
	locationOf,
	sameLocation,
	type TabLocation,
} from "../tabSession.ts";
import { RepoErrorBanner } from "./ErrorBanner.tsx";
import { RepoStrip } from "./RepoStrip.tsx";
import { TabBar } from "./TabBar.tsx";

// The changes once had a tab of their own at /changes. An installed app or a
// history entry may still open one of its URLs, which can name an open file in
// its query, so each goes to the same place under Files.
function ChangesRedirect() {
	const { search } = useLocation();
	return <Navigate to={{ pathname: "/files", search }} replace />;
}

const SessionRoutes = memo(function SessionRoutes({
	repoName,
	active,
	onRepoMissing,
}: {
	repoName: string;
	// Whether the repo's tab is the one on screen.
	active: boolean;
	onRepoMissing: (repoName: string) => void;
}) {
	const { isGitRepo, repoMissing, writesAllowed, recheckGitRepo } =
		useGitRepo(repoName);
	// A file open from the Files tab takes the whole screen, with its own bar
	// in place of the tabs. The tab's path matches as its route does, with a
	// trailing slash or in any case.
	const { search } = useLocation();
	const filesShown = useMatch("/files") !== null;
	const fileOpen = filesShown && new URLSearchParams(search).has("path");

	// The Files tab is built on its first visit, and stays built behind the
	// other tabs from then on, as an open file keeps the list built behind
	// it, so coming back to it shows its list at once, as it was left, and
	// reads it again behind it.
	const [filesBuilt, setFilesBuilt] = useState(filesShown);
	if (filesShown && !filesBuilt) setFilesBuilt(true);

	// A stored repo the server no longer resolves — renamed, deleted, or from an
	// older name format — would otherwise leave every tab failing to load.
	useEffect(() => {
		if (repoMissing) onRepoMissing(repoName);
	}, [repoMissing, repoName, onRepoMissing]);

	// Coming back to the repo's tab checks the repo again, as a tap of one of
	// its own tabs does.
	const wasActive = useRef(active);
	useEffect(() => {
		const returned = !wasActive.current && active;
		wasActive.current = active;
		if (returned) void recheckGitRepo();
	}, [active, recheckGitRepo]);

	const showGitTabs = isGitRepo !== false;

	// Each tap of a tab checks the repo again, in the background, so a repo
	// removed or renamed since it opened closes its tab.
	return (
		<div className="app">
			<div className="session-view">
				{filesBuilt && (
					<FilesPage
						key={repoName}
						hidden={!filesShown}
						tabActive={active}
						writesAllowed={writesAllowed}
					/>
				)}
				<Routes>
					<Route path="/files" element={null} />
					<Route path="/changes" element={<ChangesRedirect />} />
					{showGitTabs && (
						<Route
							path="/history"
							element={<HistoryPage tabActive={active} />}
						/>
					)}
					<Route path="*" element={<Navigate to="/files" replace />} />
				</Routes>
			</div>
			{!fileOpen && (
				<TabBar
					isGitRepo={isGitRepo}
					onNavigate={recheckGitRepo}
					repoName={repoName}
				/>
			)}
		</div>
	);
});

// A tab's own router starts afresh: the pages inside it match its location
// alone, whatever route the shell itself is under.
const NO_ROUTE = { outlet: null, matches: [], isDataRoute: false };

function withBase(basename: string, location: TabLocation): TabLocation {
	return basename === "/"
		? location
		: { ...location, pathname: `${basename}${location.pathname}` };
}

function withoutBase(basename: string, pathname: string): string {
	return basename !== "/" && pathname.startsWith(basename)
		? pathname.slice(basename.length) || "/"
		: pathname;
}

/**
 * One repo's tab: its pages, under a session naming its repo and a router of
 * its own, with nothing inside aware of any other tab. Its navigations move its
 * own location, whether or not it shows, and never touch the browser's history.
 * Once closed, it can move nothing, as when a write it sent answers late, since
 * the repo may have a new tab by then.
 *
 * It stays built while inactive, laid out and out of reach, so that switching
 * back shows it at once, with its file, side, scroll position and unsaved
 * edits as they were.
 */
const RepoTab = memo(function RepoTab({
	repoName,
	pathname,
	search,
	hash,
	active,
	basename,
	outer,
	tabClaims,
	onRepoMissing,
}: TabLocation & {
	repoName: string;
	active: boolean;
	basename: string;
	outer: Navigator;
	tabClaims: Map<string, BackClaims>;
	onRepoMissing: (repoName: string) => void;
}) {
	const { clearRepo } = useSession();
	const { moveTab } = useTabLocations();

	const activeRef = useRef(active);
	useLayoutEffect(() => {
		activeRef.current = active;
	}, [active]);

	const closedRef = useRef(false);
	useLayoutEffect(() => {
		closedRef.current = false;
		return () => {
			closedRef.current = true;
		};
	}, []);

	const claims = useMemo<BackClaims>(() => new Set(), []);
	useLayoutEffect(() => {
		tabClaims.set(repoName, claims);
		return () => {
			tabClaims.delete(repoName);
		};
	}, [tabClaims, repoName, claims]);

	const navigator = useMemo<Navigator>(() => {
		const goTo = (to: To) => {
			if (closedRef.current) return;
			const {
				pathname = "/",
				search = "",
				hash = "",
			} = typeof to === "string" ? parsePath(to) : to;
			const inside = withoutBase(basename, pathname);
			if (inside !== "/") {
				moveTab(repoName, { pathname: inside, search, hash });
			} else if (activeRef.current) {
				// The dashboard is outside every tab, and going there leaves this
				// one where it is.
				clearRepo();
			}
		};
		return {
			createHref: (to) => outer.createHref(to),
			encodeLocation: outer.encodeLocation,
			// Nothing in a tab steps back or forward: Back is the shell's.
			go: () => {},
			push: goTo,
			replace: goTo,
		};
	}, [repoName, basename, outer, moveTab, clearRepo]);

	const onScreen = useCallback(
		() => activeRef.current && !closedRef.current,
		[],
	);

	const location = useMemo(
		() => ({
			pathname: withBase(basename, { pathname, search, hash }).pathname,
			search,
			hash,
			state: null,
			key: "default",
		}),
		[basename, pathname, search, hash],
	);

	// Focus stays out of a hidden tab, so the on-screen keyboard has no reason
	// to come back, whatever took the tab off screen.
	const rootRef = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const focused = document.activeElement;
		if (
			!active &&
			focused instanceof HTMLElement &&
			rootRef.current?.contains(focused)
		) {
			focused.blur();
		}
	}, [active]);

	return (
		<div
			className={`repo-tab${active ? "" : " repo-tab--inactive"}`}
			inert={!active}
			ref={rootRef}
		>
			{/* A router refuses to start inside another. */}
			<UNSAFE_LocationContext.Provider value={null as never}>
				<UNSAFE_RouteContext.Provider value={NO_ROUTE}>
					<Router
						basename={basename}
						location={location}
						navigator={navigator}
						navigationType={NavigationType.Pop}
					>
						<RepoSessionProvider repoName={repoName}>
							<RepoErrorBanner repoName={repoName} onScreen={onScreen}>
								<BackClaimsContext.Provider value={claims}>
									<SessionRoutes
										repoName={repoName}
										active={active}
										onRepoMissing={onRepoMissing}
									/>
								</BackClaimsContext.Provider>
							</RepoErrorBanner>
						</RepoSessionProvider>
					</Router>
				</UNSAFE_RouteContext.Provider>
			</UNSAFE_LocationContext.Provider>
		</div>
	);
});

/**
 * The strip of open repos, over each repo's tab, or the dashboard. The session
 * says which shows and where, and the browser's one history entry is replaced
 * to match, so what a reload finds is where the app was. The URL says anything
 * only as the page loads, when one that isn't the active tab's moves it there.
 */
export function SessionShell() {
	const {
		repoName: activeRepo,
		openRepos,
		canGoBack,
		goBack,
		activateRepo,
		clearRepo,
		closeRepo,
	} = useSession();
	const { tabLocations, moveTab } = useTabLocations();
	const { pathname, search, hash } = useLocation();
	const { basename, navigator: outer } = useContext(UNSAFE_NavigationContext);

	// What the tab on screen has on top of it takes Back first.
	const tabClaims = useRef(new Map<string, BackClaims>()).current;
	const handleBack = useCallback(() => {
		const claims = activeRepo === null ? undefined : tabClaims.get(activeRepo);
		if (!claimBack(claims)) goBack();
	}, [activeRepo, tabClaims, goBack]);
	useBackGesture(canGoBack, handleBack);

	const tabLocationOf = (repo: string) =>
		locationOf({ locations: tabLocations }, repo);
	const view =
		activeRepo === null ? DASHBOARD_LOCATION : tabLocationOf(activeRepo);

	// The tab waits, unbuilt, while it takes in the URL the page loaded at, so
	// it never opens where it last was.
	const [adopting, setAdopting] = useState(
		() =>
			activeRepo !== null &&
			matchPath("/", pathname) === null &&
			!sameLocation({ pathname, search, hash }, view),
	);
	useLayoutEffect(() => {
		if (!adopting || activeRepo === null) return;
		moveTab(activeRepo, { pathname, search, hash });
		setAdopting(false);
	}, [adopting, activeRepo, moveTab, pathname, search, hash]);

	// The URL follows what shows, whatever brought it there, an entry left by
	// an older version of the app included.
	const { pathname: viewPath, search: viewSearch, hash: viewHash } = view;
	useEffect(() => {
		if (adopting) return;
		const shown = { pathname: viewPath, search: viewSearch, hash: viewHash };
		if (!sameLocation({ pathname, search, hash }, shown)) {
			outer.replace(withBase(basename, shown));
		}
	}, [
		adopting,
		viewPath,
		viewSearch,
		viewHash,
		pathname,
		search,
		hash,
		basename,
		outer,
	]);

	// Each tab is built the first time it is shown, so a launch reads nothing
	// for the repos it isn't showing, and stays built while it is open.
	const [built, setBuilt] = useState<string[]>([]);
	if (activeRepo !== null && !adopting && !built.includes(activeRepo)) {
		setBuilt([...built, activeRepo]);
	}

	return (
		<div className="repo-shell">
			<RepoStrip
				repos={openRepos}
				active={activeRepo}
				onSwitch={activateRepo}
				onClose={closeRepo}
				onAdd={clearRepo}
			/>
			<div className="repo-tabs">
				{built
					.filter((repo) => openRepos.includes(repo))
					.map((repo) => {
						const location = tabLocationOf(repo);
						return (
							<RepoTab
								key={repo}
								repoName={repo}
								pathname={location.pathname}
								search={location.search}
								hash={location.hash}
								active={repo === activeRepo}
								basename={basename}
								outer={outer}
								tabClaims={tabClaims}
								onRepoMissing={closeRepo}
							/>
						);
					})}
				{activeRepo === null && (
					<div className="repo-tabs-dashboard">
						<DashboardPage />
					</div>
				)}
			</div>
		</div>
	);
}
