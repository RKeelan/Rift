/**
 * The Content-Security-Policy. A page may run only scripts from its own
 * origin, load only that origin's styles, images, manifest and service worker,
 * and connect only to that origin, so the browser refuses an injected inline
 * script and any load from another origin.
 *
 * It is built from literals joined with `+`. The client's bundler cannot tell
 * that a call such as `join` has no side effects, so it would keep one in the
 * client's chunks, which import `shared` for other things.
 */
const CONTENT_SECURITY_POLICY =
	// Refuses whatever the directives below do not name: fonts, media, frames
	// and the rest.
	"default-src 'none'; " +
	"script-src 'self'; " +
	"style-src 'self'; " +
	// CodeMirror's style-mod puts the editor's styles in a <style> element it
	// adds to the document. Without 'unsafe-inline' the browser would apply it
	// only with a per-response nonce, or with a hash of a text that style-mod
	// rewrites as languages load. `style` attributes still come under style-src
	// and are refused; React and CodeMirror set styles through the CSSOM, which
	// the policy does not govern.
	"style-src-elem 'self' 'unsafe-inline'; " +
	// No data: images. CodeMirror's highlightTabs extension, which Rift does
	// not use, draws its tab marker with one.
	"img-src 'self'; " +
	"connect-src 'self'; " +
	"manifest-src 'self'; " +
	"worker-src 'self'; " +
	"base-uri 'none'; " +
	// Rift has no forms.
	"form-action 'none'; " +
	// default-src already refuses plugins; named so that loosening default-src
	// would not let them in.
	"object-src 'none'; " +
	"frame-ancestors 'none'";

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
	"Content-Security-Policy": CONTENT_SECURITY_POLICY,
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
};
