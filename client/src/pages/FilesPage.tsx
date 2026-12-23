import { Minus, Plus, RefreshCw } from "lucide-react";
import {
	type ReactNode,
	startTransition,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	createSearchParams,
	useNavigate,
	useSearchParams,
} from "react-router-dom";
import { useBackClaim } from "../backGesture.ts";
import { useErrorBanner } from "../components/ErrorBanner.tsx";
import {
	LoadFailure,
	type LoadFailureReason,
} from "../components/LoadFailure.tsx";
import {
	CONTEXT_WAIT_MS,
	FILE_MTIME_HEADER,
	type FileAction,
	type FileContext,
	type SavedContext,
	WRITES_DISABLED_LABEL,
	WRITES_UNKNOWN_LABEL,
} from "../components/TextFileEditor.tsx";
import { useSession } from "../contexts/SessionContext.tsx";
import { clearDraft } from "../drafts.ts";
import {
	NoAnswerError,
	type NoAnswerReason,
	SERVER_UNREACHABLE_MESSAGE,
	serverFetch,
} from "../serverFetch.ts";
import { readString, writeString } from "../storage.ts";
import { useEditorPreload } from "./editorPreload.ts";
import {
	type AnsweredContext,
	asText,
	FileSideView,
	type FileStatus,
	type FreshFile,
	indexText,
	type OpenAnswer,
	type OpenedFile,
	openFile,
	openParts,
	type OpenRequest,
	type SavedDiff,
} from "./FileSideView.tsx";
import { FileViewer, TreeEntry, useFileTree } from "./FileTree.tsx";
import "./FilesPage.css";

interface StatusEntry {
	path: string;
	status: FileStatus;
	staged: boolean;
}

interface StatusResponse {
	files: StatusEntry[];
}

interface CommitResponse extends StatusResponse {
	commit: string;
}

// A stage or unstage answers with the file's context too, unless the server
// gives none.
interface StageResponse extends StatusResponse {
	context?: FileContext;
}

// How a read of the status shows while it is out: as the list loading, as
// Refresh spinning, or not at all, behind a list already shown.
type StatusRead = "load" | "refresh" | "quiet";

// The folders read again when the tab comes back from another, with any
// folder holding a path that the status read with them finds joining or
// leaving the changes: the root alone, not every open folder. Each folder
// read starts a git process on the server, and with many folders open they
// would hold up the request of the next tap, such as opening a file. An open
// folder left unread misses only a file that appears or disappears without
// the status showing it, as when one is created and committed outside Rift.
// The poll misses that too while the list is shown, and Refresh reads every
// folder.
const FOLDERS_READ_ON_RETURN = ["."];

// How long the new commit's hash stands in for the refresh time.
const COMMIT_NOTE_MS = 10_000;

const BADGE_LABELS: Record<FileStatus, string> = {
	added: "A",
	modified: "M",
	deleted: "D",
	renamed: "R",
	untracked: "U",
};

function formatTimestamp(date: Date): string {
	return date.toLocaleTimeString(undefined, {
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
	});
}

function StatusBadge({ status }: { status: FileStatus }) {
	return (
		<span className={`changes-badge changes-badge--${status}`}>
			{BADGE_LABELS[status]}
		</span>
	);
}

// The unchanged files are read a folder at a time, so their section has no
// count.
function SectionHeader({ title, count }: { title: string; count?: number }) {
	return (
		<h2 className="changes-section-header">
			{title}
			{count !== undefined && (
				<span className="changes-section-count">{count}</span>
			)}
		</h2>
	);
}

// A changed file's row shows its name, with its folder under it as the
// dashboard shows a repository's path under its name. A nested repository is
// listed as its folder, trailing slash and all.
function splitPath(path: string): { name: string; dir: string } {
	const slash = path.replace(/\/$/, "").lastIndexOf("/");
	return {
		name: path.slice(slash + 1),
		dir: path.slice(0, Math.max(slash, 0)),
	};
}

const WRITES_DISABLED_TITLE = "The server does not allow changes";

/**
 * The repo's files: its changes in sections, staged, unstaged and untracked,
 * then the unchanged files as a folder tree. A directory without git has no
 * changes to show, so it gets the tree alone. While the session's History tab
 * is shown the page stays built, hidden, with nothing open. While another
 * repo's tab is shown it stays built with everything open, and does nothing
 * until its tab comes back, which reads it all again behind what it shows.
 */
export function FilesPage({
	hidden = false,
	tabActive = true,
	writesAllowed = true,
}: {
	hidden?: boolean;
	// Whether this repo's tab is the one on screen.
	tabActive?: boolean;
	writesAllowed?: boolean | null;
}) {
	// Whether the server allows changes is unknown (null) until it answers,
	// and nothing offers a change until then.
	const canWrite = writesAllowed === true;
	const writesRefused = writesAllowed === false;
	const editorReadOnlyLabel = writesRefused
		? WRITES_DISABLED_LABEL
		: WRITES_UNKNOWN_LABEL;
	const { showError, showReadError } = useErrorBanner();
	const { repoName } = useSession();
	const [searchParams, setSearchParams] = useSearchParams();
	const navigate = useNavigate();
	const [files, setFiles] = useState<StatusEntry[]>([]);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [notGitRepo, setNotGitRepo] = useState(false);
	const [actionPending, setActionPending] = useState(false);
	// The side of a file whose whole-file action from its menu is under way,
	// which the side's bar shows until the action ends.
	const [fileActionUnderWay, setFileActionUnderWay] = useState<{
		path: string;
		staged: boolean;
	} | null>(null);
	const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
	// Why the last read of the status failed, until one succeeds. Before the
	// list has been read it shows in place of the list, and afterwards, for
	// want of an answer, in place of the refresh time, with the list left as
	// last read.
	const [statusFailure, setStatusFailure] = useState<LoadFailureReason | null>(
		null,
	);
	// The open file's reread after a stage or unstage that got no answer:
	// "out" while it is, or why it got no answer either. The file's sides
	// keep what they show meanwhile, greyed out, and after a failure say so.
	const [indexReread, setIndexReread] = useState<{
		path: string;
		state: "out" | NoAnswerReason;
	} | null>(null);
	// Stops the reread, which lasts only while its file stays open.
	const rereadRef = useRef<AbortController | null>(null);
	// Counts the repo's changes as each read or answer of them is taken, so
	// the reread can tell whether any taken since it read them is newer.
	const changesTakenRef = useRef(0);
	// Bumped after a stage or unstage, which changes the index, so each side
	// takes its comparison and diff afresh, and the editor's change
	// decorations shrink or grow to what is now on its side. One from the
	// editor answers with the file's new context, kept with the token, which
	// the sides take in place of fetching it.
	const [indexChange, setIndexChange] = useState<{
		token: number;
		answer: AnsweredContext | null;
	}>({ token: 0, answer: null });
	const refreshToken = indexChange.token;
	// The refresh of the index as of the last change taken, counted as each
	// is taken rather than once it renders, so that a save's answer can tell
	// whether a stage, unstage or reload came while the save was out.
	const latestRefreshRef = useRef(0);
	// Bumped when the staged side has to read the index's text again: when
	// the working tree reloads, or when a stage or unstage answers without it.
	const [stagedContentToken, setStagedContentToken] = useState(0);
	// The working tree's text as read when the repo's tab came back, which the
	// editor takes in place, keeping its cursor and scroll, unless it holds
	// edits of its own. It holds until a save or reload, or the file closes.
	const [freshFile, setFreshFile] = useState<FreshFile | null>(null);
	// Counts the saves taken, so a reread can tell whether the file it read
	// has been written since.
	const savesTakenRef = useRef(0);
	// Whether the repo's tab came back and the working tree's text has yet to
	// be read for it, as when the server didn't answer then. Try again reads it
	// with the rest, or the text would stay behind the changes read for it.
	const fileOwedRef = useRef(false);
	// Bumped on a reload, which can find a new commit, so the staged side
	// refetches HEAD, which nothing in Rift changes while a file is open.
	const [headToken, setHeadToken] = useState(0);
	// Bumped after a save, which changes the working tree but not the index, so
	// only git's diff of the working tree is taken afresh. A save from the
	// editor answers with that diff, kept with the token, which the working
	// tree takes in place of fetching it.
	const [workingTreeChange, setWorkingTreeChange] = useState<{
		token: number;
		saved: SavedDiff | null;
	}>({ token: 0, saved: null });
	const diffRefreshToken = workingTreeChange.token;
	// Whether the open editor holds unsaved edits, which leaving the file would
	// lose and staging the whole file would leave out.
	const [editorDirty, setEditorDirty] = useState(false);
	const [confirmingDiscard, setConfirmingDiscard] = useState(false);
	// Whether storage has refused to keep those edits as a draft, so that
	// leaving the file would lose them.
	const [draftNotKept, setDraftNotKept] = useState(false);
	// The commit message being written, kept per repo so that opening a file or
	// leaving the tab doesn't lose a message typed on a phone.
	const commitDraftKey = `rift:commit-draft:${repoName}`;
	// The box reads the stored draft when it appears, below.
	const [commitMessage, setCommitMessage] = useState("");
	const [committing, setCommitting] = useState(false);
	// The short hash of the commit just made, shown for a while after it.
	const [lastCommit, setLastCommit] = useState<string | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const tree = useFileTree(repoName as string);
	const selectedPath = hidden ? null : searchParams.get("path");
	const selectedStaged = hidden ? null : searchParams.get("staged");
	const hasSelectedFile =
		selectedPath !== null &&
		(selectedStaged === "true" || selectedStaged === "false");
	const selected = hasSelectedFile
		? {
				path: selectedPath,
				staged: selectedStaged === "true",
			}
		: null;
	// A file opened from the tree of a directory without git names no side.
	const plainPath = selectedStaged === null ? selectedPath : null;
	const fileOpen = selected !== null || plainPath !== null;
	// The sides of the open file with changes: the working tree's unstaged
	// ones, the index's staged ones, or both.
	const statusOf = (staged: boolean) =>
		files.find(
			(entry) => entry.path === selectedPath && entry.staged === staged,
		)?.status ?? null;
	// Tapping the file's name in its bar switches to the other side, and the
	// name is greyed out while that side has no changes. Each side with
	// changes stays built, so switching between them is immediate; switching
	// replaces the history entry, so Back still returns to the list. The
	// working tree counts as having changes while it holds unsaved edits,
	// even ones git hasn't seen.
	const sideIsLive = (staged: boolean) =>
		statusOf(staged) !== null || (!staged && editorDirty);
	const sides =
		selected === null
			? []
			: [false, true].filter(
					(staged) => staged === selected.staged || sideIsLive(staged),
				);

	// The open file, whose sides read what they show as it opens in one
	// request, which the first of them to read it sends. It is taken as the
	// file opens, with the tokens then current, which its answer holds for,
	// and lasts until the file closes.
	const openKey =
		selected === null ? null : JSON.stringify([repoName, selected.path]);
	const [opened, setOpened] = useState<(OpenedFile & { key: string }) | null>(
		null,
	);
	if ((opened?.key ?? null) !== openKey) {
		setOpened(
			openKey === null || selected === null
				? null
				: {
						key: openKey,
						...openFile({
							repoName: repoName as string,
							path: selected.path,
							parts: [
								...new Set(
									sides.flatMap((staged) =>
										openParts(staged, statusOf(staged)),
									),
								),
							],
							untracked: statusOf(false) === "untracked",
							refreshToken: indexChange.token,
							diffRefreshToken,
							headToken,
							contentToken: stagedContentToken,
						}),
					},
		);
	}
	// The answer is kept with the file once it lands, so that each side
	// takes its parts in the render that lands it. One that has kept the
	// sides waiting CONTEXT_WAIT_MS is late, and they ask for what they lack
	// themselves. The request stops once its file closes. The check for that
	// waits for the effects to settle, since in development the effect runs a
	// second time for the same file.
	const openRequest = opened?.request;
	const currentOpenRequest = useRef<OpenRequest | undefined>(undefined);
	useEffect(() => {
		if (openRequest === undefined) return;
		currentOpenRequest.current = openRequest;
		void openRequest.read().then((answer) => {
			setOpened((current) =>
				current?.request === openRequest ? { ...current, answer } : current,
			);
		});
		const lateTimer = setTimeout(() => {
			setOpened((current) =>
				current?.request === openRequest && current.answer === undefined
					? { ...current, late: true }
					: current,
			);
		}, CONTEXT_WAIT_MS);
		return () => {
			clearTimeout(lateTimer);
			currentOpenRequest.current = undefined;
			queueMicrotask(() => {
				if (currentOpenRequest.current !== openRequest) openRequest.abort();
			});
		};
	}, [openRequest]);

	// A reread after a write without an answer, and its failure, belong to the
	// file as it was open, so both end when the file closes. The file opened
	// again reads its context afresh, as it does after any close.
	useEffect(
		() => () => {
			rereadRef.current?.abort();
			rereadRef.current = null;
			setIndexReread(null);
			setFreshFile(null);
			fileOwedRef.current = false;
		},
		// eslint-disable-next-line react-hooks/exhaustive-effect-dependencies -- each open of a file is its own
		[openKey, plainPath],
	);

	// Abort any in-flight requests on unmount
	useEffect(() => {
		return () => {
			abortRef.current?.abort();
		};
	}, []);

	const fetchStatus = useCallback(
		async (read: StatusRead = "load") => {
			// Abort any in-flight request before starting a new one
			abortRef.current?.abort();

			if (read === "refresh") {
				setRefreshing(true);
			} else if (read === "load") {
				setLoading(true);
			}

			const controller = new AbortController();
			abortRef.current = controller;

			try {
				const res = await serverFetch(
					`/api/git/status?repo=${encodeURIComponent(repoName as string)}`,
					{
						signal: controller.signal,
					},
				);
				if (res.ok) {
					const data: StatusResponse = await res.json();
					changesTakenRef.current += 1;
					setFiles(data.files);
					setNotGitRepo(false);
					setLastRefreshed(new Date());
					setStatusFailure(null);
				} else {
					const body = await res.json().catch(() => null);
					if (body?.error?.code === "NOT_GIT_REPO") {
						setNotGitRepo(true);
						setFiles([]);
						setStatusFailure(null);
					} else {
						showReadError(
							body?.error?.message ?? `Request failed (${res.status})`,
						);
						setStatusFailure("refused");
					}
				}
			} catch (err) {
				if (err instanceof DOMException && err.name === "AbortError") {
					return; // Request superseded or component unmounted
				}
				// A read without an answer says so on the page, not in the
				// banner, which the poll would otherwise fill every few seconds.
				if (err instanceof NoAnswerError) {
					setStatusFailure(err.reason);
				} else {
					showReadError(err instanceof Error ? err.message : "Network error");
					setStatusFailure("refused");
				}
			} finally {
				if (abortRef.current === controller) abortRef.current = null;
			}

			setLoading(false);
			setRefreshing(false);
		},
		[showReadError, repoName],
	);

	// Reads the list again after a failure: the status, and the tree's top
	// folder if it could not be read.
	const { retryRoot, rootFailure } = tree;
	const retryList = useCallback(
		(read: StatusRead) => {
			fetchStatus(read);
			if (rootFailure !== null) retryRoot(read !== "load");
		},
		[fetchStatus, retryRoot, rootFailure],
	);

	// Initial fetch
	useEffect(() => {
		fetchStatus();
	}, [fetchStatus]);

	// Poll every 3 seconds while the list is visible
	useEffect(() => {
		// Every selected file opens in the editor, so skip the poll whenever one
		// is open: a refetch would disrupt the buffer being edited, or flip a
		// read-only view out from under the reader. A directory without git has
		// no changes to poll for, though Refresh still asks again. Behind
		// another tab, or with the repo's whole tab out of sight, the list is
		// read again as it comes back instead.
		// After a failure, the poll tries again quietly, so the list, or the
		// failure in its place, stays as it is until a read succeeds, and the
		// list comes back by itself once the server answers again. A tick
		// leaves a read still out to finish, since a read of a server that
		// doesn't answer takes several seconds to give up on.
		const paused = fileOpen || notGitRepo || hidden || !tabActive;
		const read: StatusRead = statusFailure === null ? "refresh" : "quiet";

		function handleVisibilityChange() {
			if (document.visibilityState === "visible" && !paused) {
				retryList(read);
			}
		}

		document.addEventListener("visibilitychange", handleVisibilityChange);
		const interval = setInterval(() => {
			if (
				document.visibilityState === "visible" &&
				!paused &&
				abortRef.current === null
			) {
				retryList(read);
			}
		}, 3000);

		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			clearInterval(interval);
		};
	}, [retryList, fileOpen, notGitRepo, hidden, tabActive, statusFailure]);

	const { ensureExpanded, loadedFolderOf, refreshDirectories, refreshLoaded } =
		tree;

	// Refresh rereads the folders shown as well as the status. A pull or a
	// checkout outside Rift can change them while leaving the status clean
	// before and after, so nothing in the status would show it.
	const handleRefresh = useCallback(() => {
		fetchStatus("refresh");
		void refreshLoaded();
	}, [fetchStatus, refreshLoaded]);

	// Folders to read again once the next status is taken, with any it says
	// to read.
	const foldersAfterStatus = useRef<string[]>([]);

	// Coming back from another tab shows the list as it was left, and reads
	// it again behind it without showing it: the status, then the folders
	// read on return. Reads that find nothing changed leave the list as it
	// is, so nothing in it moves or redraws.
	const wasHidden = useRef(hidden);
	useEffect(() => {
		const reshown = wasHidden.current && !hidden;
		wasHidden.current = hidden;
		if (!reshown) return;
		foldersAfterStatus.current = FOLDERS_READ_ON_RETURN;
		fetchStatus("quiet");
	}, [hidden, fetchStatus]);

	const handleSelectFile = useCallback(
		(entry: StatusEntry) => {
			setSearchParams({
				path: entry.path,
				staged: String(entry.staged),
			});
		},
		[setSearchParams],
	);

	// An unchanged file opens as the working tree's side of a file, as an
	// unstaged change does, so an edit to it can be staged once it is saved.
	// A file of a directory without git has no sides, and opens in the editor
	// alone. It navigates rather than setting the search parameters, whose
	// setter changes with them, so the tree's entries keep the same handler
	// and need not render again as a file opens or closes.
	const handleSelectTreeFile = useCallback(
		(path: string) => {
			const params: Record<string, string> = notGitRepo
				? { path }
				: { path, staged: "false" };
			navigate({ search: `?${createSearchParams(params)}` });
		},
		[navigate, notGitRepo],
	);

	// Leaving a file of a directory without git for one of its folders opens
	// that folder in the tree.
	const handlePlainNavigate = useCallback(
		(dir: string) => {
			setSearchParams({}, { replace: true });
			if (dir !== ".") ensureExpanded(dir);
		},
		[ensureExpanded, setSearchParams],
	);

	// The files listed with the changes, left out of the tree of unchanged
	// ones. Git lists a nested repository as its folder, with a trailing
	// slash, and everything in it is untracked. The test is rebuilt only when
	// the paths change, not on every status, so the tree's entries render
	// again only then.
	const changedPaths = [...new Set(files.map((entry) => entry.path))]
		.sort()
		.join("\n");
	const isChanged = useMemo(() => {
		const paths = new Set(changedPaths.split("\n"));
		const folders = [...paths].filter((path) => path.endsWith("/"));
		return (path: string) =>
			paths.has(path) || folders.some((folder) => path.startsWith(folder));
	}, [changedPaths]);

	// The editor's code, and the languages of the changed files, load while
	// the list is idle on screen, so the first file opened need not wait on
	// them.
	useEditorPreload({
		changedPaths,
		idle: !hidden && tabActive && !fileOpen && !loading && !tree.rootLoading,
	});

	// The tree reads each folder once, as it opens, so it misses a file that
	// appears or disappears outside Rift afterwards. The status shows such a
	// file as a path joining or leaving the changes, as when a new file or a
	// deletion is committed, so the folder holding it is read again. A path
	// that joins only as modified, as on a save, was already listed. Folders
	// waiting on the status are read with these, each once.
	const changedPathsRef = useRef<Set<string> | null>(null);
	const treeLoading = tree.rootLoading;
	useEffect(() => {
		if (loading || treeLoading) return;
		const changed = new Set(files.map((entry) => entry.path));
		const previous = changedPathsRef.current;
		changedPathsRef.current = changed;
		if (previous === null) return;
		const onlyModified = (path: string) =>
			files.every(
				(entry) => entry.path !== path || entry.status === "modified",
			);
		const moved = [
			...[...changed].filter(
				(path) => !previous.has(path) && !onlyModified(path),
			),
			...[...previous].filter((path) => !changed.has(path)),
		];
		const folders = new Set([
			...foldersAfterStatus.current,
			...moved.map(loadedFolderOf),
		]);
		foldersAfterStatus.current = [];
		if (folders.size === 0) return;
		void refreshDirectories([...folders]);
	}, [files, loading, treeLoading, loadedFolderOf, refreshDirectories]);

	// Stages or unstages a whole file, asking for the file's context only
	// when told what to ask for, since a page that leaves the file has no use
	// for it. Returns the answer, or null when the action failed, which it
	// reports. A whole-file stage from the open file names the version the
	// user is looking at by its modification time, so it refuses a file that
	// changed on disk since; the list's buttons act on files that were never
	// opened, so they name none. The action stays pending until the caller
	// shows the answer, so the actions are offered again in the render that
	// shows it. An action the server didn't answer may have been made all the
	// same, so the list is read afresh, and it answers "unanswered" for the
	// caller to read afresh what else it shows.
	const applyStageAction = useCallback(
		async (
			filePath: string,
			action: "stage" | "unstage",
			context?: { head: boolean },
			expectedMtimeMs?: number,
		): Promise<StageResponse | "unanswered" | null> => {
			setActionPending(true);
			try {
				const res = await serverFetch(
					`/api/git/${action}?repo=${encodeURIComponent(repoName as string)}`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ path: filePath, context, expectedMtimeMs }),
					},
				);
				if (!res.ok) {
					const body = await res.json().catch(() => null);
					showError(
						body?.error?.code === "FILE_MODIFIED"
							? "The file changed since it was loaded. Reload before staging."
							: (body?.error?.message ?? `Request failed (${res.status})`),
					);
					setActionPending(false);
					return null;
				}
				return (await res.json()) as StageResponse;
			} catch (err) {
				showError(err instanceof Error ? err.message : "Network error");
				setActionPending(false);
				if (err instanceof NoAnswerError) {
					fetchStatus("refresh");
					return "unanswered";
				}
				return null;
			}
		},
		[fetchStatus, repoName, showError],
	);

	// Shows the repo's changes a whole-file action answers with, which ends
	// the action.
	const showFiles = useCallback((changed: StatusEntry[]) => {
		setFiles(changed);
		setLastRefreshed(new Date());
		setActionPending(false);
	}, []);

	const handleToggleStage = useCallback(
		(entry: StatusEntry) => {
			void applyStageAction(
				entry.path,
				entry.staged ? "unstage" : "stage",
			).then((answer) => {
				if (answer !== null && answer !== "unanswered") {
					showFiles(answer.files);
				}
			});
		},
		[applyStageAction, showFiles],
	);

	// The box takes the stored draft each time it appears, so a message that
	// was committed while the box was gone, as when the page was left and
	// reopened during a commit, is not offered again. It takes the draft while
	// rendering, not in an effect, so the box never appears holding the message
	// it had before.
	const hasStaged = files.some((entry) => entry.staged);
	const boxDraftKey = hasStaged ? commitDraftKey : null;
	const [takenDraftKey, setTakenDraftKey] = useState<string | null>(null);
	if (boxDraftKey !== takenDraftKey) {
		setTakenDraftKey(boxDraftKey);
		if (boxDraftKey !== null) setCommitMessage(readString(boxDraftKey));
	}

	const handleCommitMessageChange = useCallback(
		(message: string) => {
			setCommitMessage(message);
			writeString(commitDraftKey, message);
		},
		[commitDraftKey],
	);

	const handleCommit = useCallback(async () => {
		if (commitMessage.trim() === "") return;
		setActionPending(true);
		setCommitting(true);
		try {
			const res = await serverFetch(
				`/api/git/commit?repo=${encodeURIComponent(repoName as string)}`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ message: commitMessage }),
				},
			);
			if (!res.ok) {
				const body = await res.json().catch(() => null);
				showError(body?.error?.message ?? `Request failed (${res.status})`);
				return;
			}
			const data: CommitResponse = await res.json();
			setFiles(data.files);
			setLastRefreshed(new Date());
			// The box is read-only while the commit is in flight, so the draft
			// cleared here is the message that was committed.
			handleCommitMessageChange("");
			setLastCommit(data.commit.slice(0, 7));
		} catch (err) {
			showError(err instanceof Error ? err.message : "Network error");
			// A commit the server didn't answer may have been made, so the list
			// is read afresh. The message stays, as it does after any failure.
			if (err instanceof NoAnswerError) fetchStatus("refresh");
		} finally {
			setActionPending(false);
			setCommitting(false);
		}
	}, [
		commitMessage,
		fetchStatus,
		handleCommitMessageChange,
		repoName,
		showError,
	]);

	useEffect(() => {
		if (lastCommit === null) return;
		const timer = setTimeout(() => setLastCommit(null), COMMIT_NOTE_MS);
		return () => clearTimeout(timer);
	}, [lastCommit]);

	// A stage, unstage or save from the editor answers with the repo's
	// changes, which take the place of any status still on its way, read
	// before them.
	const applyChangedFiles = useCallback((changed: StatusEntry[]) => {
		abortRef.current?.abort();
		changesTakenRef.current += 1;
		setFiles(changed);
		setLastRefreshed(new Date());
		setLoading(false);
		setRefreshing(false);
	}, []);

	// A save changes the working tree, so its side takes git's diff of it
	// afresh, and the list the repo's changes: from the save's answer, or else
	// from the server. The answer holds for the refresh of the index the save
	// was sent under, since the editor calls back the handler it held then. A
	// stage, unstage or reload taken while the save was out may have changed
	// the index after the server read the answer, so then both are read
	// afresh.
	const handleEditorSaved = useCallback(
		(changed?: StatusEntry[], context?: SavedContext) => {
			savesTakenRef.current += 1;
			setFreshFile(null);
			if (
				changed === undefined ||
				context === undefined ||
				selectedPath === null ||
				refreshToken !== latestRefreshRef.current
			) {
				setWorkingTreeChange(({ token }) => ({
					token: token + 1,
					saved: null,
				}));
				fetchStatus("refresh");
				return;
			}
			applyChangedFiles(changed);
			setWorkingTreeChange(({ token }) => ({
				token: token + 1,
				saved: {
					repoName: repoName as string,
					path: selectedPath,
					refreshToken,
					diffRefreshToken: token + 1,
					diff: context.unstagedDiff,
				},
			}));
		},
		[applyChangedFiles, fetchStatus, refreshToken, repoName, selectedPath],
	);

	// A stage or unstage changes the index, so each side of the file takes
	// its comparison and diff afresh, and the staged side its text: from the
	// file's context the action answered with, or else from the server. Set
	// with the repo's changes, the context reaches each side in the render
	// that gives it its new status, so it takes the parts that status needs.
	// The context holds for the save and HEAD tokens the action was sent
	// under, since the editor calls back the handler it held then, so a save
	// made while the action was out has git's diff read afresh.
	const takeIndexChange = useCallback(
		(path: string, context: FileContext | undefined) => {
			latestRefreshRef.current += 1;
			setIndexReread(null);
			setIndexChange(({ token }) => ({
				token: token + 1,
				answer:
					context === undefined
						? null
						: {
								repoName: repoName as string,
								path,
								refreshToken: token + 1,
								diffRefreshToken,
								headToken,
								context,
							},
			}));
			if (context === undefined || indexText(context) === undefined) {
				setStagedContentToken((value) => value + 1);
			}
		},
		[diffRefreshToken, headToken, repoName],
	);

	const handleEditorIndexChange = useCallback(
		(changed: StatusEntry[], context?: FileContext) => {
			applyChangedFiles(changed);
			if (selectedPath !== null) takeIndexChange(selectedPath, context);
		},
		[applyChangedFiles, selectedPath, takeIndexChange],
	);

	// Reads afresh what a stage or unstage the server didn't answer may have
	// changed: the repo's changes, then the file's context as such an
	// action's answer gives it, which the sides take in place, as they would
	// the answer, the staged side its text with it, so nothing on screen is
	// cleared to read them. A refusal leaves each side to read what it needs
	// itself. A change to the index taken while the reread is out, as from a
	// reload, is newer than anything the reread finds, so the reread then
	// takes nothing, and it stops when the file closes. The repo's changes
	// taken after the reread read them, as from a save's answer, are newer
	// than its own, which it then leaves.
	//
	// The repo's tab coming back reads the same way, since anything may have
	// changed while it was out of sight, with the working tree's text as well.
	// That is `returning`, which leaves what the file shows on offer meanwhile
	// and reports nothing but a server that doesn't answer: the server refuses
	// a stage or save of a file changed since it was read, so nothing can act
	// on what has gone out of date, and most returns find nothing changed. A
	// save taken while it is out is newer too. A return that takes over from a
	// reread still out, `superseding`, has that reread's hold on the file to
	// end, so it sees it through whatever happens: a save leaves it the text
	// alone, and a failure leaves the sides to read for themselves.
	const rereadFile = useCallback(
		async (returning: boolean, superseding = false) => {
			if (selectedPath === null) return;
			const path = selectedPath;
			const repo = repoName as string;
			rereadRef.current?.abort();
			const controller = new AbortController();
			rereadRef.current = controller;
			const { signal } = controller;
			const startedAt = latestRefreshRef.current;
			const savesAt = savesTakenRef.current;
			const saved = () => savesTakenRef.current !== savesAt;
			const overtaken = () =>
				latestRefreshRef.current !== startedAt ||
				(returning && !superseding && saved());
			if (returning) fileOwedRef.current = true;
			const readsFile = fileOwedRef.current;
			if (!returning) setIndexReread({ path, state: "out" });
			try {
				const statusRes = await serverFetch(
					`/api/git/status?repo=${encodeURIComponent(repo)}`,
					{ signal },
				);
				const changed = statusRes.ok
					? ((await statusRes.json()) as StatusResponse).files
					: null;
				// The repo's changes taken from here on, as from a save's answer, are
				// newer than these.
				const changesReadAt = changesTakenRef.current;
				if (signal.aborted || overtaken()) return;
				const params = new URLSearchParams({
					repo,
					path,
					parts: `${readsFile ? "file," : ""}unstagedDiff,stagedDiff,index,head`,
				});
				if (
					changed?.some(
						(entry) => entry.path === path && entry.status === "untracked",
					)
				) {
					params.set("untracked", "true");
				}
				const openRes = await serverFetch(`/api/git/open?${params}`, {
					signal,
				});
				const answer = openRes.ok
					? ((await openRes.json()) as OpenAnswer)
					: null;
				if (signal.aborted || overtaken()) return;
				if (!returning) setIndexReread(null);
				if (
					changed === null ||
					!answer?.unstagedDiff ||
					!answer.stagedDiff ||
					!answer.index
				) {
					fetchStatus("refresh");
					takeIndexChange(path, undefined);
					return;
				}
				if (changesTakenRef.current === changesReadAt)
					applyChangedFiles(changed);
				if (readsFile) fileOwedRef.current = false;
				if (answer.file && "content" in answer.file && !saved()) {
					setFreshFile({
						path,
						text: asText(answer.file.content),
						mtimeMs: answer.file.mtimeMs,
					});
				}
				takeIndexChange(path, {
					unstagedDiff: answer.unstagedDiff,
					stagedDiff: answer.stagedDiff,
					index: answer.index,
					head: answer.head,
				});
			} catch (err) {
				if (signal.aborted || overtaken()) return;
				if (err instanceof NoAnswerError) {
					setIndexReread({ path, state: err.reason });
				} else if (!returning) {
					setIndexReread(null);
					showError(err instanceof Error ? err.message : "Network error");
				} else if (superseding) {
					takeIndexChange(path, undefined);
				}
			} finally {
				if (rereadRef.current === controller) rereadRef.current = null;
			}
		},
		[
			applyChangedFiles,
			fetchStatus,
			repoName,
			selectedPath,
			showError,
			takeIndexChange,
		],
	);
	const rereadIndexChange = useCallback(() => rereadFile(false), [rereadFile]);

	// Stops a read of a file of a directory without git, and drops what one
	// found: a reload or a save knows better.
	const dropFileRead = useCallback(() => {
		rereadRef.current?.abort();
		setFreshFile(null);
	}, []);

	// Coming back to the repo's tab shows what it had at once, and reads it
	// again behind it, since another session may have changed the repo
	// meanwhile. An editor with unsaved edits keeps them, and the status alone
	// is read for it: a save then refuses a file changed since it was loaded,
	// as it would have without the switch. A file of a directory without git
	// has nothing else to read.
	const readOnReturn = useRef(() => {});
	readOnReturn.current = () => {
		setFreshFile(null);
		if (selected !== null) {
			if (editorDirty) fetchStatus("quiet");
			else void rereadFile(true, indexReread?.state === "out");
		} else if (plainPath !== null) {
			// It stops when the file closes, or a newer read, a reload or a save
			// comes along.
			const path = plainPath;
			rereadRef.current?.abort();
			const controller = new AbortController();
			rereadRef.current = controller;
			const { signal } = controller;
			void serverFetch(
				`/api/files/content?repo=${encodeURIComponent(repoName as string)}&path=${encodeURIComponent(path)}`,
				{ signal },
			)
				.then(async (res) => {
					if (!res.ok) return;
					const text = await res.text();
					const mtime = res.headers.get(FILE_MTIME_HEADER);
					if (signal.aborted || mtime === null) return;
					setFreshFile({ path, text, mtimeMs: Number(mtime) });
				})
				.catch(() => {});
		} else if (!hidden) {
			foldersAfterStatus.current = FOLDERS_READ_ON_RETURN;
			fetchStatus("quiet");
		}
	};
	const wasTabActive = useRef(tabActive);
	useEffect(() => {
		const returned = !wasTabActive.current && tabActive;
		wasTabActive.current = tabActive;
		if (returned) readOnReturn.current();
	}, [tabActive]);

	// The context holds only while its file stays open. With the file closed,
	// changes from outside Rift can reach the index, so a side opened again
	// reads its context afresh, as one does when an answer comes after the
	// file was left.
	const answeredContext = indexChange.answer;
	useEffect(() => {
		if (
			answeredContext !== null &&
			(answeredContext.repoName !== repoName ||
				answeredContext.path !== selectedPath)
		) {
			setIndexChange(({ token }) => ({ token, answer: null }));
		}
	}, [answeredContext, repoName, selectedPath]);

	// So does a save's diff, for the same reason: the working tree can change
	// outside Rift too.
	const savedDiff = workingTreeChange.saved;
	useEffect(() => {
		if (
			savedDiff !== null &&
			(savedDiff.repoName !== repoName || savedDiff.path !== selectedPath)
		) {
			setWorkingTreeChange(({ token }) => ({ token, saved: null }));
		}
	}, [savedDiff, repoName, selectedPath]);

	// Reloading rereads the file, and git's diff and the comparison have to be
	// reread with it for the editor's line numbers to match git's again. The
	// status is reread too, since the poll is off while a file is open, and
	// changes from outside Rift decide which sides have changes. A reload of
	// the working tree also reloads the staged side, which reloads itself.
	const handleEditorReload = useCallback(
		(staged: boolean) => {
			latestRefreshRef.current += 1;
			setIndexReread(null);
			setFreshFile(null);
			fileOwedRef.current = false;
			setIndexChange(({ token }) => ({ token: token + 1, answer: null }));
			setHeadToken((value) => value + 1);
			if (!staged) setStagedContentToken((value) => value + 1);
			fetchStatus("refresh");
		},
		[fetchStatus],
	);

	const leaveDetail = useCallback(() => {
		setConfirmingDiscard(false);
		setEditorDirty(false);
		setSearchParams({}, { replace: true });
	}, [setSearchParams]);

	// Leaving through the bar's arrow asks first when there are unsaved edits.
	// Android's Back gesture answers the question if it is showing, and asks it
	// when no draft could be kept. With a draft kept, it leaves, and reopening
	// the file offers the draft back. The other ways out, such as a desktop
	// browser's Back, cannot be held up, and leave the edits to the draft.
	useBackClaim(() => {
		if (confirmingDiscard) {
			setConfirmingDiscard(false);
			return true;
		}
		if (editorDirty && draftNotKept) {
			setConfirmingDiscard(true);
			return true;
		}
		return false;
	});
	const handleBack = useCallback(() => {
		if (editorDirty) {
			setConfirmingDiscard(true);
			return;
		}
		leaveDetail();
	}, [editorDirty, leaveDetail]);

	const discardAndLeave = useCallback(() => {
		if (repoName && selectedPath !== null) {
			clearDraft(repoName, selectedPath);
		}
		leaveDetail();
	}, [leaveDetail, repoName, selectedPath]);

	useEffect(() => {
		if (!editorDirty) setConfirmingDiscard(false);
	}, [editorDirty]);

	// An untracked file stages whole through the editor, which names the version
	// on screen by its modification time. Like the page's own action on the
	// whole file, staging it returns to the list; staging some of its lines
	// stays in the file, as for any other change.
	const handleUntrackedStaged = useCallback(
		(changed: StatusEntry[]) => {
			applyChangedFiles(changed);
			leaveDetail();
		},
		[applyChangedFiles, leaveDetail],
	);

	const handleWholeFileAction = useCallback(
		async (staged: boolean, mtimeMs: number | null) => {
			// Staging the whole file acts on it as saved, not as shown, so it
			// waits until the editor's edits are saved.
			if (selectedPath === null || (!staged && editorDirty)) return;
			// Staging can move the file between sections, so the current
			// selection may no longer exist afterwards; return to the list
			// showing the new state. Unstaging while the working tree holds
			// unsaved edits shows the working tree instead, so the edits stay
			// on screen, drawn from the file's context the answer gives.
			const toWorkingTree = staged && editorDirty;
			setFileActionUnderWay({ path: selectedPath, staged });
			const answer = await applyStageAction(
				selectedPath,
				staged ? "unstage" : "stage",
				toWorkingTree ? { head: false } : undefined,
				// Staging waits while the buffer has unsaved edits, so the text
				// on screen is the file as loaded or saved.
				!staged && mtimeMs !== null ? mtimeMs : undefined,
			);
			if (answer === null) {
				setFileActionUnderWay(null);
				return;
			}
			// The index may or may not have changed, so the file's sides read
			// their context afresh, as the list does.
			if (answer === "unanswered") {
				setFileActionUnderWay(null);
				void rereadIndexChange();
				return;
			}
			if (toWorkingTree) {
				// The router shows the switch in a transition, so the rest goes in
				// the same one: the staged side closes in the frame that would
				// otherwise first draw it with the index's new text, and the
				// action ends with it, not before, which would offer it again.
				startTransition(() => {
					applyChangedFiles(answer.files);
					setActionPending(false);
					setFileActionUnderWay(null);
					takeIndexChange(selectedPath, answer.context);
					setSearchParams(
						{ path: selectedPath, staged: "false" },
						{ replace: true },
					);
				});
			} else {
				showFiles(answer.files);
				// The router leaves the file in a transition, so the action ends
				// in the same one, and the bar says it is under way until the
				// list takes the file's place.
				startTransition(() => {
					setFileActionUnderWay(null);
					leaveDetail();
				});
			}
		},
		[
			applyChangedFiles,
			applyStageAction,
			editorDirty,
			leaveDetail,
			rereadIndexChange,
			selectedPath,
			setSearchParams,
			showFiles,
			takeIndexChange,
		],
	);

	// Detail view: every change type, and an unchanged file, opens in the
	// editor.
	let fileView: ReactNode = null;
	if (selected) {
		// Staging or unstaging the whole file, offered in each side's menu.
		const fileActionFor =
			(staged: boolean) =>
			(label: string): FileAction => ({
				label,
				onClick: (mtimeMs) => {
					void handleWholeFileAction(staged, mtimeMs);
				},
				// Staging waits until the working tree's unsaved edits are
				// saved, and the bar offers Save meanwhile, so only refused
				// writes need explaining. A side with no changes, such as an
				// unchanged file's working tree, has nothing to act on.
				disabled:
					actionPending ||
					!canWrite ||
					(!staged && editorDirty) ||
					statusOf(staged) === null,
				title: writesRefused ? WRITES_DISABLED_TITLE : undefined,
				pending:
					fileActionUnderWay?.path === selected.path &&
					fileActionUnderWay.staged === staged,
			});
		// A stage that builds the staged side asks for HEAD's copy for it.
		const askForHead = !sides.includes(true);
		// The reread of the file after a stage or unstage that got no answer.
		const reread =
			indexReread !== null && indexReread.path === selected.path
				? indexReread.state
				: null;
		const switchTo = (staged: boolean) => {
			if (staged === selected.staged) return;
			setSearchParams(
				{ path: selected.path, staged: String(staged) },
				{ replace: true },
			);
		};
		// The file takes the whole screen, with each side's bar at its foot.
		// Asking before unsaved edits are discarded floats over the editor,
		// above the bar, so nothing moves.
		fileView = (
			<div className="changes-diff-view">
				{confirmingDiscard && (
					<div className="changes-discard-confirm" role="alert">
						<span className="changes-discard-confirm-text">
							Discard unsaved changes?
						</span>
						<button
							type="button"
							className="changes-discard-button"
							onClick={() => setConfirmingDiscard(false)}
						>
							Keep editing
						</button>
						<button
							type="button"
							className="changes-discard-button changes-discard-button--danger"
							onClick={discardAndLeave}
						>
							Discard
						</button>
					</div>
				)}
				<div className="changes-diff-content">
					{sides.map((staged) => (
						<FileSideView
							key={String(staged)}
							repoName={repoName as string}
							path={selected.path}
							staged={staged}
							status={statusOf(staged)}
							active={staged === selected.staged}
							refreshToken={refreshToken}
							diffRefreshToken={diffRefreshToken}
							headToken={headToken}
							answeredContext={answeredContext}
							savedDiff={savedDiff}
							opened={opened}
							contentToken={stagedContentToken}
							askForHead={askForHead}
							showError={showReadError}
							canWrite={canWrite}
							freshFile={freshFile}
							readOnlyLabel={editorReadOnlyLabel}
							onBack={handleBack}
							otherSide={{
								available: sideIsLive(!staged),
								show: () => switchTo(!staged),
							}}
							fileAction={fileActionFor(staged)}
							onSaved={handleEditorSaved}
							onStaged={handleEditorIndexChange}
							onUntrackedStaged={handleUntrackedStaged}
							onUnstaged={handleEditorIndexChange}
							onUnanswered={rereadIndexChange}
							rereading={reread === "out"}
							rereadFailure={reread === "out" ? null : reread}
							asking={confirmingDiscard}
							onReload={() => handleEditorReload(staged)}
							onDirtyChange={setEditorDirty}
							onDraftNotKeptChange={setDraftNotKept}
						/>
					))}
				</div>
			</div>
		);
	} else if (plainPath !== null) {
		// A file opened from the tree of a directory without git.
		fileView = (
			<FileViewer
				filePath={plainPath}
				onNavigate={handlePlainNavigate}
				repo={repoName as string}
				writesAllowed={writesAllowed}
				freshFile={freshFile?.path === plainPath ? freshFile : null}
				onReload={dropFileRead}
				onWritten={dropFileRead}
			/>
		);
	}

	const staged = files.filter((f) => f.staged);
	const unstaged = files.filter((f) => !f.staged && f.status !== "untracked");
	const untracked = files.filter((f) => f.status === "untracked");
	// The list waits for the status and the tree's top folder together, which
	// are fetched at once, so it appears whole, or else, if either could not
	// be read, the failure appears in its place.
	const listLoading = loading || tree.rootLoading;
	const listFailure =
		(lastRefreshed === null && !notGitRepo ? statusFailure : null) ??
		rootFailure;
	// A list already shown stays as last read while the server doesn't
	// answer, and says so in place of the refresh time.
	const listStale =
		statusFailure !== null && statusFailure !== "refused" && !listFailure;

	const changeRow = (entry: StatusEntry) => {
		const action = entry.staged ? "Unstage" : "Stage";
		const { name, dir } = splitPath(entry.path);
		return (
			<div
				className="changes-file-row"
				key={`${entry.staged ? "staged" : "unstaged"}-${entry.path}`}
			>
				<button
					type="button"
					className="changes-file-entry"
					onClick={() => handleSelectFile(entry)}
				>
					<StatusBadge status={entry.status} />
					<span className="changes-file-text">
						<span className="changes-file-name">{name}</span>
						{dir !== "" && <span className="changes-file-dir">{dir}</span>}
					</span>
				</button>
				<button
					type="button"
					className="changes-file-action"
					onClick={() => handleToggleStage(entry)}
					disabled={actionPending || !canWrite}
					aria-label={`${action} ${entry.path}`}
					title={writesRefused ? WRITES_DISABLED_TITLE : action}
				>
					{entry.staged ? <Minus size={20} /> : <Plus size={20} />}
				</button>
			</div>
		);
	};

	// The folder tree, under the changes or, for a directory without git, alone.
	// Its card is left empty when every file at the top is listed with the
	// changes, and is not drawn then.
	const treeList = (
		<>
			{tree.nodes.length === 0 ? (
				<div className="changes-message">No files found</div>
			) : (
				<div className="changes-card">
					{tree.nodes.map((node) => (
						<TreeEntry
							key={node.path}
							node={node}
							onToggle={tree.toggleDirectory}
							onFileSelect={handleSelectTreeFile}
							isHidden={notGitRepo ? undefined : isChanged}
							depth={0}
						/>
					))}
				</div>
			)}
			{tree.truncated && (
				<div className="files-truncated">
					Not all entries are displayed. The directory contains more than 1,000
					items.
				</div>
			)}
		</>
	);

	// The list stays built and laid out behind an open file or another tab,
	// hidden, so going back only shows it again, scrolled where it was. Its
	// poll pauses meanwhile.
	return (
		<div className={`files-view${hidden ? " files-view--hidden" : ""}`}>
			<div
				className={`changes-page${fileOpen || hidden || !tabActive ? " changes-page--hidden" : ""}`}
			>
				<header className="changes-header">
					<h1 className="changes-header-title">Files</h1>
					{lastCommit !== null ? (
						// eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- output is for the result of a calculation
						<span className="changes-timestamp" role="status">
							Committed {lastCommit}
						</span>
					) : listStale ? (
						// eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- output is for the result of a calculation
						<span className="changes-timestamp" role="status">
							{SERVER_UNREACHABLE_MESSAGE}
						</span>
					) : (
						lastRefreshed && (
							<span className="changes-timestamp">
								Last refreshed {formatTimestamp(lastRefreshed)}
							</span>
						)
					)}
					<button
						type="button"
						className={`changes-refresh-button${refreshing ? " changes-refresh-button--spinning" : ""}`}
						onClick={handleRefresh}
						aria-label="Refresh"
						title="Refresh"
					>
						<RefreshCw size={20} />
					</button>
				</header>

				{writesRefused && (
					<div className="changes-readonly-note" role="note">
						Read-only: the server does not allow changes, so staging and editing
						are disabled.
					</div>
				)}

				<div className="changes-list">
					{listLoading && <div className="changes-message">Loading...</div>}

					{!listLoading && listFailure && (
						<LoadFailure
							failure={listFailure}
							what="files"
							onRetry={() => retryList("load")}
						/>
					)}

					{!listLoading && !listFailure && notGitRepo && treeList}

					{!listLoading && !listFailure && !notGitRepo && (
						<>
							{files.length === 0 && (
								<div className="changes-message">Working tree clean</div>
							)}

							{staged.length > 0 && (
								<section className="changes-section">
									<SectionHeader title="Staged" count={staged.length} />
									<div className="changes-card">
										{staged.map(changeRow)}
										<div className="changes-commit">
											<textarea
												className="changes-commit-message"
												value={commitMessage}
												onChange={(event) =>
													handleCommitMessageChange(event.target.value)
												}
												placeholder="Commit message"
												aria-label="Commit message"
												rows={3}
												disabled={!canWrite}
												readOnly={committing}
											/>
											<button
												type="button"
												className="changes-commit-button"
												onClick={() => {
													void handleCommit();
												}}
												disabled={
													actionPending ||
													!canWrite ||
													commitMessage.trim() === ""
												}
												title={
													writesRefused ? WRITES_DISABLED_TITLE : undefined
												}
											>
												{committing ? "Committing..." : "Commit"}
											</button>
										</div>
									</div>
								</section>
							)}

							{unstaged.length > 0 && (
								<section className="changes-section">
									<SectionHeader title="Unstaged" count={unstaged.length} />
									<div className="changes-card">{unstaged.map(changeRow)}</div>
								</section>
							)}

							{untracked.length > 0 && (
								<section className="changes-section">
									<SectionHeader title="Untracked" count={untracked.length} />
									<div className="changes-card">{untracked.map(changeRow)}</div>
								</section>
							)}

							<section className="changes-section">
								<SectionHeader title="Unchanged" />
								{treeList}
							</section>
						</>
					)}
				</div>
			</div>
			{fileView}
		</div>
	);
}
