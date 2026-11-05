/**
 * Which repos have tabs, which one shows, and where each one is. Back follows
 * from where the active tab is, so it stays in its repo whatever the other tabs
 * have done. The browser's history plays no part: its one entry is replaced to
 * show where the active tab is.
 */

/** A place in a repo's tab, without the app's base path. */
export interface TabLocation {
	pathname: string;
	search: string;
	hash: string;
}

export interface TabSession {
	// The repo whose tab shows, or null on the dashboard.
	active: string | null;
	// The repos with a tab, in the order the strip shows them.
	open: string[];
	// Where each open repo's tab is.
	locations: Record<string, TabLocation>;
	// The tab that + or Home left for the dashboard, which Back returns to.
	returnTo: string | null;
}

/** Where a repo's tab opens, which is also its list. */
export const NEW_TAB_LOCATION: TabLocation = {
	pathname: "/files",
	search: "",
	hash: "",
};

export const DASHBOARD_LOCATION: TabLocation = {
	pathname: "/",
	search: "",
	hash: "",
};

// A tab's path matches its route with a trailing slash or in any case.
function routeOf(pathname: string): string {
	return pathname.replace(/\/+$/, "").toLowerCase() || "/";
}

export function sameLocation(a: TabLocation, b: TabLocation): boolean {
	return (
		routeOf(a.pathname) === routeOf(b.pathname) &&
		a.search === b.search &&
		a.hash === b.hash
	);
}

export function locationOf(
	session: Pick<TabSession, "locations">,
	repo: string,
): TabLocation {
	return session.locations[repo] ?? NEW_TAB_LOCATION;
}

/** Shows a repo's tab, opening one on Files if it has none. */
export function activate(session: TabSession, repo: string): TabSession {
	if (
		session.active === repo &&
		session.returnTo === null &&
		session.open.includes(repo)
	) {
		return session;
	}
	return {
		active: repo,
		open: session.open.includes(repo) ? session.open : [...session.open, repo],
		locations: session.locations[repo]
			? session.locations
			: { ...session.locations, [repo]: NEW_TAB_LOCATION },
		returnTo: null,
	};
}

/** Leaves the tab showing for the dashboard, which Back returns from. */
export function toDashboard(session: TabSession): TabSession {
	if (session.active === null) return session;
	return { ...session, active: null, returnTo: session.active };
}

/** Whether Back has anything to do. If not, it leaves the app. */
export function canGoBack(session: TabSession): boolean {
	return session.active !== null || session.returnTo !== null;
}

/**
 * Back: from a file or History to the tab's list, from the list to the
 * dashboard, which then lets Back leave the app, and from a dashboard reached by
 * + or Home to the tab it came from.
 */
export function goBack(session: TabSession): TabSession {
	const { active, returnTo } = session;
	if (active === null) {
		return returnTo === null
			? session
			: { ...session, active: returnTo, returnTo: null };
	}
	if (sameLocation(locationOf(session, active), NEW_TAB_LOCATION)) {
		return { ...session, active: null, returnTo: null };
	}
	return {
		...session,
		locations: { ...session.locations, [active]: NEW_TAB_LOCATION },
	};
}

/**
 * Closes a repo's tab and forgets where it was. If it was showing, its
 * neighbour shows, as it was left, or the dashboard, if it was the last.
 */
export function closeTab(session: TabSession, repo: string): TabSession {
	if (!session.open.includes(repo)) return session;
	const place = session.open.indexOf(repo);
	const open = session.open.filter((name) => name !== repo);
	const { [repo]: _closed, ...locations } = session.locations;
	return {
		open,
		locations,
		active:
			session.active === repo
				? (open[Math.min(place, open.length - 1)] ?? null)
				: session.active,
		returnTo: session.returnTo === repo ? null : session.returnTo,
	};
}

/**
 * A navigation by a repo's tab, whether or not it shows, as when a stage
 * finishes and leaves the file in a tab out of sight.
 */
export function moveTab(
	session: TabSession,
	repo: string,
	location: TabLocation,
): TabSession {
	if (!session.open.includes(repo)) return session;
	return sameLocation(locationOf(session, repo), location)
		? session
		: { ...session, locations: { ...session.locations, [repo]: location } };
}

// A tab's location is a path of the app's, other than the dashboard's. Two
// leading slashes would name another host.
function isTabLocation(location: Partial<TabLocation> | null): boolean {
	return (
		typeof location?.pathname === "string" &&
		/^\/[^/\\]/.test(location.pathname) &&
		typeof location.search === "string" &&
		(location.search === "" || location.search.startsWith("?")) &&
		typeof location.hash === "string" &&
		(location.hash === "" || location.hash.startsWith("#"))
	);
}

/** Reads stored locations, dropping any that isn't a good one. */
export function parseLocations(stored: string): Record<string, TabLocation> {
	try {
		const parsed: unknown = JSON.parse(stored || "{}");
		if (typeof parsed !== "object" || parsed === null) return {};
		return Object.fromEntries(
			Object.entries(parsed).filter(([, location]) => isTabLocation(location)),
		);
	} catch {
		return {};
	}
}
