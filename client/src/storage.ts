/**
 * Persisted UI state is a convenience, and storage can be full, blocked or
 * missing, so every access may fail. A read that fails finds nothing, and a
 * write that fails leaves things as they were; neither may break the view.
 */

/**
 * Reads a JSON array of strings from `localStorage`, treating a missing,
 * malformed, or wrongly typed value as empty.
 */
export function readStringArray(key: string): string[] {
	try {
		const stored = readString(key);
		if (!stored) return [];
		const parsed: unknown = JSON.parse(stored);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((value): value is string => typeof value === "string");
	} catch {
		return [];
	}
}

export function writeStringArray(key: string, values: string[]): void {
	writeString(key, JSON.stringify(values));
}

/** Reads a string from `localStorage`, treating a missing value as empty. */
export function readString(key: string): string {
	try {
		return window.localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

/** Writes a string to `localStorage`, removing the key for an empty one. */
export function writeString(key: string, value: string): void {
	try {
		if (value === "") {
			window.localStorage.removeItem(key);
		} else {
			window.localStorage.setItem(key, value);
		}
	} catch {
		// See above.
	}
}
