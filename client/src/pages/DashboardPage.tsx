import {
	Check,
	ChevronDown,
	ChevronRight,
	FolderGit2,
	LoaderCircle,
	SquareTerminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SESSION_LABEL, fillSessionLabel } from "shared";
import {
	LoadFailure,
	type LoadFailureReason,
} from "../components/LoadFailure.tsx";
import { useSession } from "../contexts/SessionContext.tsx";
import { useApi } from "../hooks/useApi.ts";
import { splitRootLabel } from "../repoName.ts";
import { readStringArray, writeStringArray } from "../storage.ts";
import "./DashboardPage.css";

interface RepoEntry {
	name: string;
	path: string;
}

interface RepoGroup {
	label: string;
	repos: RepoEntry[];
}

const COLLAPSED_ROOTS_KEY = "rift:collapsed-roots";
const RECENTS_SHOWN = 5;
// How long the button shows that a session started.
const STARTED_SHOWN_MS = 3000;

type StartState = "idle" | "starting" | "started";

/**
 * Starts a session in a repo through the server's session command. It shows
 * that the session is starting, then that it started, and a failure goes to
 * the error banner.
 */
function StartSessionButton({
	repoName,
	title,
	labelTemplate,
}: {
	repoName: string;
	title: string;
	labelTemplate: string;
}) {
	const { request } = useApi();
	const [state, setState] = useState<StartState>("idle");
	const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(
		() => () => {
			if (resetTimer.current) clearTimeout(resetTimer.current);
		},
		[],
	);

	const start = useCallback(async () => {
		if (resetTimer.current) clearTimeout(resetTimer.current);
		setState("starting");
		const result = await request<{ started: boolean }>("/api/sessions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ repo: repoName }),
		});
		if (!result) {
			setState("idle");
			return;
		}
		setState("started");
		resetTimer.current = setTimeout(() => setState("idle"), STARTED_SHOWN_MS);
	}, [request, repoName]);

	const label =
		state === "started"
			? `Session started in ${title}`
			: fillSessionLabel(labelTemplate, splitRootLabel(repoName).repo);
	return (
		<button
			type="button"
			className="session-start"
			onClick={start}
			disabled={state === "starting"}
			aria-label={label}
			title={label}
		>
			{state === "starting" && (
				<LoaderCircle size={22} className="session-start-spinner" />
			)}
			{state === "started" && <Check size={22} />}
			{state === "idle" && <SquareTerminal size={22} />}
		</button>
	);
}

function groupByRoot(repos: RepoEntry[]): RepoGroup[] {
	const groups = new Map<string, RepoEntry[]>();
	for (const repo of repos) {
		const { label } = splitRootLabel(repo.name);
		const existing = groups.get(label);
		if (existing) {
			existing.push(repo);
		} else {
			groups.set(label, [repo]);
		}
	}
	// The server sorts by qualified name, so both the groups and their contents
	// come out in order without sorting again.
	return [...groups].map(([label, entries]) => ({ label, repos: entries }));
}

function RepoCard({
	repo,
	title,
	onSelect,
	sessionLabel,
}: {
	repo: RepoEntry;
	title: string;
	onSelect: (repoName: string) => void;
	sessionLabel: string | null;
}) {
	return (
		<div className="session-card-row">
			<button
				type="button"
				className="session-card"
				onClick={() => onSelect(repo.name)}
				aria-label={`Open repository ${repo.name}`}
			>
				<div className="session-card-header">
					<FolderGit2 size={18} className="session-card-icon" />
					<h3 className="session-card-repo">{title}</h3>
				</div>
				<p className="session-card-path">{repo.path}</p>
			</button>
			{sessionLabel !== null && (
				<StartSessionButton
					repoName={repo.name}
					title={title}
					labelTemplate={sessionLabel}
				/>
			)}
		</div>
	);
}

/**
 * The repositories to open. A repo already open goes back to its tab as it was
 * left. Any other opens on Files, which shows a repo's changes above its tree,
 * and the tree alone for a directory without git.
 */
export function DashboardPage() {
	const { request } = useApi();
	const { selectRepo, recentRepos } = useSession();
	const [repos, setRepos] = useState<RepoEntry[]>([]);
	// The label template of the button that starts a session in a repo, or
	// null when the server can't start sessions.
	const [sessionLabel, setSessionLabel] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [failure, setFailure] = useState<LoadFailureReason | null>(null);
	const [collapsedRoots, setCollapsedRoots] = useState<string[]>(() =>
		readStringArray(COLLAPSED_ROOTS_KEY),
	);
	const [showAllRecents, setShowAllRecents] = useState(false);

	const fetchRepos = useCallback(async () => {
		setLoading(true);
		setFailure(null);
		// A refusal's reason shows in the error banner. A request with no
		// answer, as when the device has dropped off the tailnet, says so in
		// place of the list.
		let failed: LoadFailureReason = "refused";
		const data = await request<{
			repos: RepoEntry[];
			canStartSessions?: boolean;
			sessionLabel?: string;
		}>("/api/repos", {
			onUnreachable: (reason) => {
				failed = reason;
			},
		});
		if (data) {
			setRepos(data.repos);
			setSessionLabel(
				data.canStartSessions === true
					? (data.sessionLabel ?? DEFAULT_SESSION_LABEL)
					: null,
			);
		} else {
			setFailure(failed);
		}
		setLoading(false);
	}, [request]);

	useEffect(() => {
		fetchRepos();
	}, [fetchRepos]);

	// A remembered repo that no longer resolves — renamed, deleted, or from an
	// older name format — must not become a card that only fails when tapped.
	const recents = useMemo(() => {
		const byName = new Map(repos.map((repo) => [repo.name, repo]));
		return recentRepos
			.map((name) => byName.get(name))
			.filter((repo): repo is RepoEntry => repo !== undefined);
	}, [repos, recentRepos]);

	const groups = useMemo(() => groupByRoot(repos), [repos]);

	const toggleRoot = useCallback(
		(label: string) => {
			const next = collapsedRoots.includes(label)
				? collapsedRoots.filter((name) => name !== label)
				: [...collapsedRoots, label];
			setCollapsedRoots(next);
			writeStringArray(COLLAPSED_ROOTS_KEY, next);
		},
		[collapsedRoots],
	);

	const visibleRecents = showAllRecents
		? recents
		: recents.slice(0, RECENTS_SHOWN);

	return (
		<div className="dashboard-page">
			<header className="dashboard-header">
				<h1 className="dashboard-title">Repositories</h1>
			</header>

			<div className="dashboard-content">
				{loading && (
					<div className="dashboard-message">Loading repositories...</div>
				)}
				{!loading && failure && (
					<LoadFailure
						failure={failure}
						what="repositories"
						onRetry={fetchRepos}
					/>
				)}
				{!loading && !failure && repos.length === 0 && (
					<div className="dashboard-empty">
						<p>No repositories found</p>
						<p className="dashboard-empty-hint">
							Check your <code>REPOS_ROOT</code> configuration
						</p>
					</div>
				)}
				{!loading && recents.length > 0 && (
					<section className="dashboard-section">
						<h2 className="dashboard-section-title">Recent</h2>
						<div className="session-list">
							{visibleRecents.map((repo) => (
								<RepoCard
									key={repo.name}
									repo={repo}
									title={repo.name}
									onSelect={selectRepo}
									sessionLabel={sessionLabel}
								/>
							))}
						</div>
						{recents.length > RECENTS_SHOWN && (
							<button
								type="button"
								className="dashboard-more"
								onClick={() => setShowAllRecents((shown) => !shown)}
							>
								{showAllRecents
									? "Show fewer"
									: `Show ${recents.length - RECENTS_SHOWN} more`}
							</button>
						)}
					</section>
				)}
				{!loading &&
					groups.map((group) => {
						const collapsed = collapsedRoots.includes(group.label);
						return (
							<section className="dashboard-section" key={group.label}>
								<button
									type="button"
									className="dashboard-group-header"
									onClick={() => toggleRoot(group.label)}
									aria-expanded={!collapsed}
								>
									{collapsed ? (
										<ChevronRight size={18} />
									) : (
										<ChevronDown size={18} />
									)}
									<span className="dashboard-group-label">{group.label}</span>
									<span className="dashboard-group-count">
										{group.repos.length}
									</span>
								</button>
								{!collapsed && (
									<div className="session-list">
										{group.repos.map((repo) => (
											<RepoCard
												key={repo.name}
												repo={repo}
												title={splitRootLabel(repo.name).repo}
												onSelect={selectRepo}
												sessionLabel={sessionLabel}
											/>
										))}
									</div>
								)}
							</section>
						);
					})}
			</div>
		</div>
	);
}
