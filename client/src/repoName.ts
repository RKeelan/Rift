// Every name the server returns is qualified by its root label, so the label is
// everything up to the first slash. An unqualified name should not occur, but
// grouping it under itself keeps a stray entry visible instead of dropping it.
export function splitRootLabel(name: string): { label: string; repo: string } {
	const separator = name.indexOf("/");
	if (separator === -1) return { label: name, repo: name };
	return { label: name.slice(0, separator), repo: name.slice(separator + 1) };
}
