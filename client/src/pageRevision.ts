import { createHash } from "node:crypto";
import type { VitePWAOptions } from "vite-plugin-pwa";

type ManifestTransform = NonNullable<
	NonNullable<VitePWAOptions["workbox"]>["manifestTransforms"]
>[number];

/**
 * A precache manifest transform, run by the build, that folds a hash of the
 * headers the server sends with the page into the page's revision. The
 * service worker answers navigations with its cached copy of the page, which
 * keeps the headers it was fetched with, and Workbox revises the page by its
 * content alone. With the headers folded in, a change to them changes the
 * worker, so installed apps update and fetch the page again.
 *
 * `url` is the page's entry in the manifest, relative to the worker.
 */
export function foldHeadersIntoRevision(
	url: string,
	headers: Readonly<Record<string, string>>,
): ManifestTransform {
	return (entries) => {
		const page = entries.find((entry) => entry.url === url);
		if (!page?.revision) {
			throw new Error(`The precache manifest has no revised entry for ${url}`);
		}
		const revision = createHash("md5")
			.update(page.revision)
			.update(JSON.stringify(headers))
			.digest("hex");
		return {
			manifest: entries.map((entry) =>
				entry === page ? { ...entry, revision } : entry,
			),
		};
	};
}
