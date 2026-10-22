/**
 * Headers the server puts on every response it writes, refusals and errors
 * included. No page may frame Rift, so another site cannot load it in a hidden
 * frame and turn a user's taps into stages, commits and saves. Browsers take
 * each response's Content-Type as given rather than guessing from its body,
 * and requests from Rift's pages send no Referer.
 *
 * The client's build folds a hash of these into the page's precache revision
 * (see `client/src/pageRevision.ts`), so a change to them reaches installed
 * apps.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"Content-Security-Policy": "frame-ancestors 'none'",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
};
