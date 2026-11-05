import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { LoadFailureReason } from "../components/LoadFailure.tsx";
import {
	TextFileEditor,
	WRITES_DISABLED_LABEL,
	WRITES_UNKNOWN_LABEL,
} from "../components/TextFileEditor.tsx";
import { useApi } from "../hooks/useApi.ts";
import "./FileTree.css";

interface DirEntry {
	name: string;
	type: "file" | "directory";
	size: number;
}

interface DirListing {
	entries: DirEntry[];
	truncated: boolean;
}

export interface TreeNode {
	name: string;
	path: string;
	type: "file" | "directory";
	size: number;
	children?: TreeNode[];
	expanded: boolean;
	loading: boolean;
}

function findNode(nodes: TreeNode[], dirPath: string): TreeNode | null {
	for (const node of nodes) {
		if (node.path === dirPath) return node;
		if (node.children) {
			const found = findNode(node.children, dirPath);
			if (found) return found;
		}
	}
	return null;
}

// Applies `update` to the node at `dirPath`, wherever it sits in the tree.
// Only the folders holding it are copied, and an update that returns the
// node it was given leaves the tree as it was, so the entries drawn from
// every node left alone need not render again.
function updateNode(
	nodes: TreeNode[],
	dirPath: string,
	update: (node: TreeNode) => TreeNode,
): TreeNode[] {
	let changed = false;
	const updated = nodes.map((node) => {
		let next = node;
		if (node.path === dirPath) {
			next = update(node);
		} else if (node.children && dirPath.startsWith(`${node.path}/`)) {
			const children = updateNode(node.children, dirPath, update);
			if (children !== node.children) next = { ...node, children };
		}
		if (next !== node) changed = true;
		return next;
	});
	return changed ? updated : nodes;
}

// A folder's entries read again, keeping each folder that is still there as
// it was, open or closed, with whatever had been read of it. Entries that
// read as they did are given back as they were.
function mergeListing(previous: TreeNode[], fresh: TreeNode[]): TreeNode[] {
	const kept = new Map(previous.map((node) => [node.path, node]));
	const merged = fresh.map((node) => {
		const old = kept.get(node.path);
		return old?.type === node.type ? old : node;
	});
	const same =
		merged.length === previous.length &&
		merged.every((node, index) => node === previous[index]);
	return same ? previous : merged;
}

/**
 * The repo's folder tree, read a folder at a time as each is opened.
 */
export function useFileTree(repoName: string) {
	const { request } = useApi();
	const [nodes, setNodes] = useState<TreeNode[]>([]);
	const nodesRef = useRef<TreeNode[]>([]);
	nodesRef.current = nodes;
	const [rootLoading, setRootLoading] = useState(true);
	// Why the top folder could not be read, until it is.
	const [rootFailure, setRootFailure] = useState<LoadFailureReason | null>(
		null,
	);
	const [truncated, setTruncated] = useState(false);

	// Null when the listing could not be read. A failure shows in the error
	// banner unless it is silent or the caller takes it through
	// onUnreachable.
	const fetchDirectory = useCallback(
		async (
			dirPath: string,
			silent = false,
			onUnreachable?: (reason: LoadFailureReason) => void,
		): Promise<{ nodes: TreeNode[]; truncated: boolean } | null> => {
			const data = await request<DirListing>(
				`/api/files?repo=${encodeURIComponent(repoName)}&path=${encodeURIComponent(dirPath)}`,
				{ silent, onUnreachable },
			);
			if (!data) return null;
			return {
				nodes: data.entries.map((entry) => ({
					name: entry.name,
					path: dirPath === "." ? entry.name : `${dirPath}/${entry.name}`,
					type: entry.type,
					size: entry.size,
					expanded: false,
					loading: false,
				})),
				truncated: data.truncated,
			};
		},
		[request, repoName],
	);

	// Load root directory on mount, and again on retryRoot. A read that gets
	// no answer says why in rootFailure rather than in the error banner, for
	// the page to say in place of the list.
	const [rootRead, setRootRead] = useState({ count: 0, quiet: false });
	const retryRoot = useCallback((quiet = false) => {
		setRootRead(({ count }) => ({ count: count + 1, quiet }));
	}, []);
	useEffect(() => {
		let current = true;
		if (!rootRead.quiet) setRootLoading(true);
		(async () => {
			let failure: LoadFailureReason = "refused";
			const listing = await fetchDirectory(".", false, (reason) => {
				failure = reason;
			});
			if (!current) return;
			if (listing || !rootRead.quiet) {
				setNodes(listing?.nodes ?? []);
				setTruncated(listing?.truncated ?? false);
			}
			setRootFailure(listing ? null : failure);
			setRootLoading(false);
		})();
		return () => {
			current = false;
		};
	}, [fetchDirectory, rootRead]);

	const toggleDirectory = useCallback(
		async (dirPath: string) => {
			// Read current state from ref to avoid stale closures
			const target = findNode(nodesRef.current, dirPath);
			if (target?.type !== "directory") return;

			setNodes((prev) =>
				updateNode(prev, dirPath, (node) => {
					if (node.expanded) {
						return { ...node, expanded: false };
					}
					if (node.children) {
						return { ...node, expanded: true };
					}
					return { ...node, expanded: true, loading: true };
				}),
			);

			if (!target.expanded && !target.children) {
				const children = (await fetchDirectory(dirPath))?.nodes ?? [];
				setNodes((prev) =>
					updateNode(prev, dirPath, (node) => ({
						...node,
						children,
						loading: false,
					})),
				);
			}
		},
		[fetchDirectory],
	);

	const ensureExpanded = useCallback(
		(dirPath: string) => {
			const target = findNode(nodesRef.current, dirPath);
			if (target?.type !== "directory" || target.expanded) return;
			toggleDirectory(dirPath);
		},
		[toggleDirectory],
	);

	// The folder holding `path` whose entries have been read, or the root, which
	// always has been.
	const loadedFolderOf = useCallback((path: string): string => {
		let dir = path.replace(/\/$/, "");
		do {
			const slash = dir.lastIndexOf("/");
			dir = slash === -1 ? "." : dir.slice(0, slash);
		} while (dir !== "." && !findNode(nodesRef.current, dir)?.children);
		return dir;
	}, []);

	// Reads folders again in the background, and takes what they hold in one
	// update once every one has answered. A folder that reads as it did keeps
	// its nodes, so nothing drawn from them renders again, and one that cannot
	// be read keeps the entries it has.
	const refreshDirectories = useCallback(
		async (dirPaths: string[]) => {
			const listings = await Promise.all(
				dirPaths.map((dirPath) => fetchDirectory(dirPath, true)),
			);
			setNodes((prev) =>
				dirPaths.reduce((nodes, dirPath, index) => {
					const listing = listings[index];
					if (!listing) return nodes;
					if (dirPath === ".") return mergeListing(nodes, listing.nodes);
					return updateNode(nodes, dirPath, (node) => {
						if (!node.children) return node;
						const children = mergeListing(node.children, listing.nodes);
						return children === node.children ? node : { ...node, children };
					});
				}, prev),
			);
			const root = listings[dirPaths.indexOf(".")];
			if (root) {
				setTruncated(root.truncated);
				setRootFailure(null);
			}
		},
		[fetchDirectory],
	);

	// Reads again the root and every folder whose entries have been read,
	// open or closed.
	const refreshLoaded = useCallback(() => {
		const loaded = ["."];
		const collect = (list: TreeNode[]) => {
			for (const node of list) {
				if (!node.children) continue;
				loaded.push(node.path);
				collect(node.children);
			}
		};
		collect(nodesRef.current);
		return refreshDirectories(loaded);
	}, [refreshDirectories]);

	return {
		nodes,
		rootLoading,
		rootFailure,
		retryRoot,
		truncated,
		toggleDirectory,
		ensureExpanded,
		loadedFolderOf,
		refreshDirectories,
		refreshLoaded,
	};
}

// Memoised, since the tree can hold a thousand entries and the page renders
// it again whenever its own state changes, even while a file is open over it.
export const TreeEntry = memo(function TreeEntry({
	node,
	onToggle,
	onFileSelect,
	isHidden,
	depth,
}: {
	node: TreeNode;
	onToggle: (path: string) => void;
	onFileSelect: (path: string) => void;
	// Files to leave out, such as those listed with the changes. Folders stay,
	// however much of them is left out.
	isHidden?: (path: string) => boolean;
	depth: number;
}) {
	if (node.type === "file" && isHidden?.(node.path)) return null;

	const handleClick = () => {
		if (node.type === "directory") {
			onToggle(node.path);
		} else {
			onFileSelect(node.path);
		}
	};

	return (
		<>
			<button
				type="button"
				className="tree-entry"
				onClick={handleClick}
				style={{ paddingLeft: `${depth * 1.25 + 1}rem` }}
			>
				{node.type === "directory" ? (
					<span className="tree-entry-icon tree-entry-icon--folder">
						{node.expanded ? <FolderOpen size={18} /> : <Folder size={18} />}
					</span>
				) : (
					<span className="tree-entry-icon">
						<File size={18} />
					</span>
				)}
				<span className="tree-entry-name">{node.name}</span>
				{node.type === "directory" && (
					<ChevronRight
						size={18}
						className={`tree-chevron ${node.expanded ? "tree-chevron-open" : ""}`}
					/>
				)}
			</button>
			{node.expanded && node.loading && (
				<div
					className="tree-loading"
					style={{ paddingLeft: `${(depth + 1) * 1.25 + 1}rem` }}
				>
					Loading...
				</div>
			)}
			{node.expanded &&
				node.children?.map((child) => (
					<TreeEntry
						key={child.path}
						node={child}
						onToggle={onToggle}
						onFileSelect={onFileSelect}
						isHidden={isHidden}
						depth={depth + 1}
					/>
				))}
		</>
	);
});

/**
 * A file opened from the tree of a directory without git: the editor alone,
 * whose Back opens the file's folder in the tree.
 */
export function FileViewer({
	filePath,
	onNavigate,
	repo,
	writesAllowed,
	freshFile,
	onReload,
	onWritten,
}: {
	filePath: string;
	onNavigate: (dir: string) => void;
	repo: string;
	writesAllowed: boolean | null;
	// The file as read when the repo's tab came back, which the editor takes
	// in place unless it holds edits of its own.
	freshFile?: { text: string; mtimeMs: number } | null;
	onReload?: () => void;
	onWritten?: () => void;
}) {
	return (
		<div className="file-viewer">
			<TextFileEditor
				filePath={filePath}
				repo={repo}
				readOnly={writesAllowed !== true}
				readOnlyLabel={
					writesAllowed === false ? WRITES_DISABLED_LABEL : WRITES_UNKNOWN_LABEL
				}
				onBack={() => {
					const slash = filePath.lastIndexOf("/");
					onNavigate(slash === -1 ? "." : filePath.slice(0, slash));
				}}
				backLabel="Back to file tree"
				text={freshFile?.text}
				textMtimeMs={freshFile?.mtimeMs}
				onReload={onReload}
				onWritten={onWritten}
			/>
		</div>
	);
}
