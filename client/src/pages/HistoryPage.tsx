import { ArrowLeft, ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DiffViewer } from "../components/DiffViewer.tsx";
import { useErrorBanner } from "../components/ErrorBanner.tsx";
import {
	LoadFailure,
	type LoadFailureReason,
} from "../components/LoadFailure.tsx";
import { useSession } from "../contexts/SessionContext.tsx";
import { NoAnswerError, serverFetch } from "../serverFetch.ts";
import "./HistoryPage.css";

interface Commit {
	hash: string;
	author: string;
	date: string;
	subject: string;
}

interface LogResponse {
	commits: Commit[];
}

interface CommitFile {
	path: string;
	status: string;
	additions: number;
	deletions: number;
}

interface CommitDetailResponse {
	hash: string;
	author: string;
	date: string;
	subject: string;
	files: CommitFile[];
}

interface DiffResponse {
	diff: string;
	truncated: boolean;
}

const PAGE_SIZE = 25;

const STATUS_LABELS: Record<string, string> = {
	A: "A",
	M: "M",
	D: "D",
	R: "R",
	C: "C",
	T: "T",
};

function formatRelativeDate(isoDate: string): string {
	const date = new Date(isoDate);
	const now = new Date();
	const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);

	if (seconds < 60) return "just now";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days}d ago`;
	// Twelve 30-day months come to 360 days, five short of a year.
	if (days < 365) return `${Math.min(Math.floor(days / 30), 11)}mo ago`;
	return `${Math.floor(days / 365)}y ago`;
}

// Why a read failed: for want of an answer, which the screen says in place of
// what it would show, or refused, whose reason the error banner shows.
function failureOf(err: unknown): LoadFailureReason {
	return err instanceof NoAnswerError ? err.reason : "refused";
}

function StatusBadge({ status }: { status: string }) {
	const label = STATUS_LABELS[status] ?? status;
	const className =
		status === "A"
			? "added"
			: status === "D"
				? "deleted"
				: status === "R"
					? "renamed"
					: "modified";
	return (
		<span className={`history-badge history-badge--${className}`}>{label}</span>
	);
}

export function HistoryPage({
	tabActive = true,
}: {
	// Whether this repo's tab is the one on screen.
	tabActive?: boolean;
}) {
	const { showReadError: showError } = useErrorBanner();
	const { repoName } = useSession();
	const [commits, setCommits] = useState<Commit[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);
	const [hasMore, setHasMore] = useState(true);
	const [notGitRepo, setNotGitRepo] = useState(false);
	const [expandedHash, setExpandedHash] = useState<string | null>(null);
	const expandedHashRef = useRef<string | null>(null);
	const [expandedFiles, setExpandedFiles] = useState<CommitFile[]>([]);
	const [expandedLoading, setExpandedLoading] = useState(false);
	const [selectedFile, setSelectedFile] = useState<{
		hash: string;
		path: string;
	} | null>(null);
	// The file whose diff was last asked for, as it was asked for, so an
	// answer that comes after the view has left it, or asked for it again,
	// shows nothing.
	const selectedFileRef = useRef<object | null>(null);
	const [diff, setDiff] = useState<string | null>(null);
	const [diffTruncated, setDiffTruncated] = useState(false);
	const [diffLoading, setDiffLoading] = useState(false);
	// Why the first page of the log, an opened commit's files, or a file's
	// diff could not be read, each shown in place of what it would show.
	const [logFailure, setLogFailure] = useState<LoadFailureReason | null>(null);
	const [expandedFailure, setExpandedFailure] =
		useState<LoadFailureReason | null>(null);
	const [diffFailure, setDiffFailure] = useState<LoadFailureReason | null>(
		null,
	);
	const abortRef = useRef<AbortController | null>(null);

	useEffect(() => {
		return () => {
			abortRef.current?.abort();
		};
	}, []);

	// Counts the reads of the log, so a quiet read can tell that another has
	// come along since.
	const logReadsRef = useRef(0);

	const fetchLog = useCallback(
		async (offset: number, append: boolean) => {
			logReadsRef.current += 1;
			abortRef.current?.abort();
			const controller = new AbortController();
			abortRef.current = controller;

			if (append) {
				setLoadingMore(true);
			} else {
				setLoading(true);
				setLogFailure(null);
			}

			// The first page's failure shows in place of the list, and a later
			// page's in the error banner, with the list left as it is.
			const fail = (failure: LoadFailureReason, message: string) => {
				if (append || failure === "refused") showError(message);
				if (!append) setLogFailure(failure);
			};

			try {
				const params = new URLSearchParams({
					repo: repoName as string,
					limit: String(PAGE_SIZE),
					offset: String(offset),
				});
				const res = await serverFetch(`/api/git/log?${params}`, {
					signal: controller.signal,
				});

				if (res.ok) {
					const data: LogResponse = await res.json();
					setNotGitRepo(false);
					if (append) {
						setCommits((prev) => [...prev, ...data.commits]);
					} else {
						setCommits(data.commits);
					}
					setHasMore(data.commits.length === PAGE_SIZE);
				} else {
					const body = await res.json().catch(() => null);
					if (body?.error?.code === "NOT_GIT_REPO") {
						setNotGitRepo(true);
						setCommits([]);
					} else {
						fail(
							"refused",
							body?.error?.message ?? `Request failed (${res.status})`,
						);
					}
				}
			} catch (err) {
				if (err instanceof DOMException && err.name === "AbortError") return;
				fail(
					failureOf(err),
					err instanceof Error ? err.message : "Network error",
				);
			}

			setLoading(false);
			setLoadingMore(false);
		},
		[showError, repoName],
	);

	useEffect(() => {
		fetchLog(0, false);
	}, [fetchLog]);

	// Coming back to the repo's tab reads the first page again behind what it
	// shows, and takes only commits new at the top, so the list stays scrolled
	// where it was. A first page that doesn't lead into the list, as after a
	// rewrite of the history, replaces it. A read that fails changes nothing.
	const commitsRef = useRef(commits);
	commitsRef.current = commits;
	const readLogAgain = useCallback(async () => {
		const readsAt = logReadsRef.current;
		try {
			const params = new URLSearchParams({
				repo: repoName as string,
				limit: String(PAGE_SIZE),
				offset: "0",
			});
			const res = await serverFetch(`/api/git/log?${params}`);
			if (!res.ok) return;
			const page = ((await res.json()) as LogResponse).commits;
			if (logReadsRef.current !== readsAt) return;
			const shown = commitsRef.current;
			if (shown.length === 0 || page[0]?.hash === shown[0].hash) return;
			const joinsAt = page.findIndex(({ hash }) => hash === shown[0].hash);
			if (joinsAt === -1) {
				setCommits(page);
				setHasMore(page.length === PAGE_SIZE);
			} else {
				setCommits([...page.slice(0, joinsAt), ...shown]);
			}
		} catch {
			// The list stays as it was read.
		}
	}, [repoName]);
	const wasTabActive = useRef(tabActive);
	useEffect(() => {
		const returned = !wasTabActive.current && tabActive;
		wasTabActive.current = tabActive;
		if (returned) void readLogAgain();
	}, [tabActive, readLogAgain]);

	const reloadLog = useCallback(() => {
		fetchLog(0, false);
	}, [fetchLog]);

	const handleLoadMore = useCallback(() => {
		fetchLog(commits.length, true);
	}, [fetchLog, commits.length]);

	const fetchCommitFiles = useCallback(
		async (hash: string) => {
			setExpandedFiles([]);
			setExpandedFailure(null);
			setExpandedLoading(true);

			try {
				const res = await serverFetch(
					`/api/git/commit/${encodeURIComponent(hash)}?repo=${encodeURIComponent(repoName as string)}`,
				);
				if (expandedHashRef.current !== hash) return;
				if (res.ok) {
					const data: CommitDetailResponse = await res.json();
					setExpandedFiles(data.files);
				} else {
					const body = await res.json().catch(() => null);
					showError(body?.error?.message ?? `Request failed (${res.status})`);
					setExpandedFailure("refused");
				}
			} catch (err) {
				if (expandedHashRef.current !== hash) return;
				const failure = failureOf(err);
				if (failure === "refused") {
					showError(err instanceof Error ? err.message : "Network error");
				}
				setExpandedFailure(failure);
			}

			setExpandedLoading(false);
		},
		[showError, repoName],
	);

	const handleToggleCommit = useCallback(
		(hash: string) => {
			if (expandedHashRef.current === hash) {
				setExpandedHash(null);
				expandedHashRef.current = null;
				setExpandedFiles([]);
				return;
			}

			setExpandedHash(hash);
			expandedHashRef.current = hash;
			void fetchCommitFiles(hash);
		},
		[fetchCommitFiles],
	);

	const handleSelectFile = useCallback(
		async (hash: string, filePath: string) => {
			const selection = { hash, path: filePath };
			selectedFileRef.current = selection;
			setSelectedFile(selection);
			setDiffLoading(true);
			setDiffFailure(null);
			setDiff(null);
			setDiffTruncated(false);

			try {
				const params = new URLSearchParams({
					repo: repoName as string,
					path: filePath,
				});
				const res = await serverFetch(
					`/api/git/commit/${encodeURIComponent(hash)}/diff?${params}`,
				);
				if (selectedFileRef.current !== selection) return;
				if (res.ok) {
					const data: DiffResponse = await res.json();
					setDiff(data.diff);
					setDiffTruncated(data.truncated);
				} else {
					const body = await res.json().catch(() => null);
					showError(body?.error?.message ?? `Request failed (${res.status})`);
					setDiffFailure("refused");
				}
			} catch (err) {
				if (selectedFileRef.current !== selection) return;
				const failure = failureOf(err);
				if (failure === "refused") {
					showError(err instanceof Error ? err.message : "Network error");
				}
				setDiffFailure(failure);
			}

			setDiffLoading(false);
		},
		[showError, repoName],
	);

	const handleBackFromDiff = useCallback(() => {
		selectedFileRef.current = null;
		setSelectedFile(null);
		setDiff(null);
		setDiffTruncated(false);
	}, []);

	// Diff view
	if (selectedFile) {
		return (
			<div className="history-diff-view">
				<header className="history-diff-header">
					<button
						type="button"
						className="history-back-button"
						onClick={handleBackFromDiff}
						aria-label="Back to commit"
					>
						<ArrowLeft size={18} />
					</button>
					<span className="history-diff-filename">{selectedFile.path}</span>
					<span className="history-diff-hash">
						{selectedFile.hash.slice(0, 7)}
					</span>
				</header>
				<div className="history-diff-content">
					{diffLoading && (
						<div className="history-message">Loading diff...</div>
					)}
					{!diffLoading && diffFailure && (
						<LoadFailure
							failure={diffFailure}
							what="the diff"
							onRetry={() => {
								void handleSelectFile(selectedFile.hash, selectedFile.path);
							}}
						/>
					)}
					{!diffLoading && diff !== null && diff.length === 0 && (
						<div className="history-message">No diff available</div>
					)}
					{!diffLoading && diff !== null && diff.length > 0 && (
						<DiffViewer diff={diff} />
					)}
					{diffTruncated && (
						<div className="history-diff-truncated">
							Diff truncated (exceeds 1 MB)
						</div>
					)}
				</div>
			</div>
		);
	}

	// Commit list view
	return (
		<div className="history-page">
			<header className="history-header">
				<span className="history-header-title">History</span>
			</header>

			<div className="history-list">
				{loading && <div className="history-message">Loading...</div>}

				{!loading && logFailure && (
					<LoadFailure
						failure={logFailure}
						what="history"
						onRetry={reloadLog}
					/>
				)}

				{!loading && notGitRepo && (
					<div className="history-error">Not a git repository</div>
				)}

				{!loading && !logFailure && !notGitRepo && commits.length === 0 && (
					<div className="history-message">No commits yet</div>
				)}

				{!loading &&
					!logFailure &&
					!notGitRepo &&
					commits.map((commit) => (
						<div key={commit.hash} className="history-commit">
							<button
								type="button"
								className="history-commit-row"
								onClick={() => handleToggleCommit(commit.hash)}
							>
								<span className="history-commit-chevron">
									{expandedHash === commit.hash ? (
										<ChevronDown size={16} />
									) : (
										<ChevronRight size={16} />
									)}
								</span>
								<span className="history-commit-info">
									<span className="history-commit-subject">
										{commit.subject}
									</span>
									<span className="history-commit-meta">
										<span className="history-commit-hash">
											{commit.hash.slice(0, 7)}
										</span>
										<span className="history-commit-author">
											{commit.author}
										</span>
										<span className="history-commit-date">
											{formatRelativeDate(commit.date)}
										</span>
									</span>
								</span>
							</button>

							{expandedHash === commit.hash && (
								<div className="history-commit-files">
									{expandedLoading && (
										<div className="history-message history-message--inline">
											Loading files...
										</div>
									)}
									{!expandedLoading && expandedFailure && (
										<LoadFailure
											failure={expandedFailure}
											what="the commit's files"
											onRetry={() => {
												void fetchCommitFiles(commit.hash);
											}}
											compact
										/>
									)}
									{!expandedLoading &&
										!expandedFailure &&
										expandedFiles.length === 0 && (
											<div className="history-message history-message--inline">
												No changed files
											</div>
										)}
									{!expandedLoading &&
										expandedFiles.map((file) => (
											<button
												type="button"
												key={file.path}
												className="history-file-entry"
												onClick={() => handleSelectFile(commit.hash, file.path)}
											>
												<StatusBadge status={file.status} />
												<span className="history-file-path">{file.path}</span>
												<span className="history-file-stats">
													{file.additions > 0 && (
														<span className="history-stat-add">
															+{file.additions}
														</span>
													)}
													{file.deletions > 0 && (
														<span className="history-stat-del">
															-{file.deletions}
														</span>
													)}
												</span>
											</button>
										))}
								</div>
							)}
						</div>
					))}

				{!loading &&
					!logFailure &&
					!notGitRepo &&
					hasMore &&
					commits.length > 0 && (
						<button
							type="button"
							className="history-load-more"
							onClick={handleLoadMore}
							disabled={loadingMore}
						>
							{loadingMore ? "Loading..." : "Load more"}
						</button>
					)}
			</div>
		</div>
	);
}
