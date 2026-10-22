import type { IncomingHttpHeaders } from "node:http";
import net from "node:net";
import type { RequestHandler } from "express";

// Rift has two kinds of caller. Local processes on this machine (the Vite dev
// proxy, a browser on the desktop) reach the loopback-bound server
// directly and send no proxy headers; they already have filesystem access, so
// the server trusts them. Everyone else arrives through `tailscale serve`, which
// adds forwarding headers and stamps the caller's Tailscale identity, replacing
// any identity header the caller sent. A request carrying any sign of a proxy
// is therefore treated as remote and must name an allowed login.
//
// A web page in a local browser can also reach the server, by pointing its own
// domain at 127.0.0.1 (DNS rebinding). Its requests never pass through
// tailscaled, so it can send any header it likes, identity headers included,
// but the browser sets `Host` to the page's own domain. So before either rule
// applies, a request's `Host` must name a loopback host or one of the allowed
// host names, the names by which `tailscale serve` is reached.

// Headers whose presence marks a request as having passed through a proxy.
// tailscaled sets the `tailscale-*` identity headers and the `x-forwarded-*`
// family; the rest are what other proxies commonly add.
const PROXY_HEADER_PREFIXES = ["tailscale-", "x-forwarded-"];
const PROXY_HEADERS = new Set([
	"forwarded",
	"via",
	"x-real-ip",
	"x-client-ip",
	"true-client-ip",
	"cf-connecting-ip",
]);

const LOGIN_HEADER = "tailscale-user-login";
const FUNNEL_HEADER = "tailscale-funnel-request";

export type RequestOrigin =
	| { kind: "local"; host: string | null }
	| {
			kind: "proxied";
			host: string | null;
			login: string | null;
			funnel: boolean;
	  };

export type AccessDecision =
	| { allowed: true }
	| {
			allowed: false;
			reason: "host-not-allowed" | "funnel" | "no-login" | "login-not-allowed";
	  };

function headerValue(value: string | string[] | undefined): string | null {
	if (value === undefined) return null;
	const joined = Array.isArray(value) ? value.join(", ") : value;
	const trimmed = joined.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function classifyRequest(headers: IncomingHttpHeaders): RequestOrigin {
	const proxied = Object.keys(headers).some((name) => {
		const lower = name.toLowerCase();
		return (
			PROXY_HEADERS.has(lower) ||
			PROXY_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
		);
	});
	const host = headerValue(headers.host);
	if (!proxied) return { kind: "local", host };
	return {
		kind: "proxied",
		host,
		login: headerValue(headers[LOGIN_HEADER]),
		funnel: headers[FUNNEL_HEADER] !== undefined,
	};
}

export function decideAccess(
	origin: RequestOrigin,
	allowedLogins: ReadonlySet<string>,
	allowedHosts: ReadonlySet<string>,
): AccessDecision {
	if (!isAllowedHost(origin.host, allowedHosts)) {
		return { allowed: false, reason: "host-not-allowed" };
	}
	if (origin.kind === "local") return { allowed: true };
	if (origin.funnel) return { allowed: false, reason: "funnel" };
	if (origin.login === null) return { allowed: false, reason: "no-login" };
	if (!allowedLogins.has(origin.login.toLowerCase())) {
		return { allowed: false, reason: "login-not-allowed" };
	}
	return { allowed: true };
}

/** Splits `RIFT_ALLOWED_LOGINS` into lower-cased logins. */
export function parseAllowedLogins(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(",")
		.map((login) => login.trim().toLowerCase())
		.filter((login) => login.length > 0);
}

const HOST_NAME = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;

/**
 * Splits `RIFT_ALLOWED_HOSTS` into lower-cased host names. An entry that is not
 * a bare host name or IPv4 address, such as one with a scheme, port or path, is
 * refused rather than cut down to its host, since the check ignores ports and
 * paths and an entry that named them would promise a restriction it lacks.
 */
export function parseAllowedHosts(value: string | undefined): string[] {
	if (!value) return [];
	const hosts = value
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter((host) => host.length > 0);
	for (const host of hosts) {
		if (!HOST_NAME.test(host)) {
			throw new Error(
				`RIFT_ALLOWED_HOSTS entry "${host}" is not a host name or IPv4 ` +
					"address. List the names clients use to reach Rift through " +
					"tailscale serve, separated by commas, without a scheme, port or " +
					"path, such as machine.example-tailnet.ts.net.",
			);
		}
	}
	return hosts;
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Interprets `RIFT_ALLOW_WRITES`; anything but a recognised truthy value is false. */
export function parseAllowWrites(value: string | undefined): boolean {
	return value !== undefined && TRUTHY.has(value.trim().toLowerCase());
}

/**
 * True when `host` names a loopback interface: an address in 127.0.0.0/8, `::1`,
 * or `localhost`. Header-less requests are trusted as local, which is only safe
 * when nothing outside this machine can connect except through tailscaled.
 */
export function isLoopbackHost(host: string): boolean {
	const value = host.trim().toLowerCase();
	if (value === "localhost") return true;
	if (net.isIPv4(value)) return value.split(".")[0] === "127";
	if (net.isIPv6(value)) {
		// Canonicalise so spellings such as 0:0:0:0:0:0:0:1 are recognised.
		try {
			return new URL(`http://[${value}]`).hostname === "[::1]";
		} catch {
			return false;
		}
	}
	return false;
}

// A `Host` header is a name or IPv4 address, or a bracketed IPv6 address, then
// an optional port.
const HOST_HEADER = /^(?:\[([^\]]*)\]|([^:[\]]*))(?::\d+)?$/;

/**
 * True when a `Host` header names a loopback host or one of `allowedHosts`,
 * which are lower-cased. Its port, if any, is ignored.
 */
export function isAllowedHost(
	value: string | null,
	allowedHosts: ReadonlySet<string>,
): boolean {
	const match = value === null ? null : HOST_HEADER.exec(value);
	if (!match) return false;
	const [, ipv6, name] = match;
	if (ipv6 !== undefined) return net.isIPv6(ipv6) && isLoopbackHost(ipv6);
	if (name === undefined) return false;
	return allowedHosts.has(name.toLowerCase()) || isLoopbackHost(name);
}

/** Returns the bind address from `HOST`, refusing anything but loopback. */
export function resolveHost(value: string | undefined): string {
	const host = value?.trim() || "127.0.0.1";
	if (!isLoopbackHost(host)) {
		throw new Error(
			`HOST=${host} is not a loopback address. Rift trusts requests that ` +
				"arrive without proxy headers as coming from this machine, which is " +
				"only safe while tailscale serve is the sole way in from outside. " +
				"Bind to 127.0.0.1 (the default), ::1, or localhost, and expose Rift " +
				"with tailscale serve.",
		);
	}
	return host;
}

const DENIAL_MESSAGES: Record<
	Exclude<AccessDecision, { allowed: true }>["reason"],
	string
> = {
	"host-not-allowed":
		"Rift does not answer to this host name; add it to RIFT_ALLOWED_HOSTS " +
		"on the server to allow it",
	funnel: "Rift is not available through Tailscale Funnel",
	"no-login": "Proxied requests must carry an allowed Tailscale identity",
	"login-not-allowed": "This Tailscale login is not allowed to use Rift",
};

/**
 * Refuses requests whose `Host` is neither loopback nor an allowed host name,
 * and proxied requests unless they carry an allowed Tailscale login.
 */
export function identityGate(
	allowedLogins: readonly string[],
	allowedHosts: readonly string[],
): RequestHandler {
	const logins = new Set(allowedLogins.map((login) => login.toLowerCase()));
	const hosts = new Set(allowedHosts.map((host) => host.toLowerCase()));
	return (req, res, next) => {
		const origin = classifyRequest(req.headers);
		const decision = decideAccess(origin, logins, hosts);
		if (decision.allowed) {
			next();
			return;
		}
		let detail = origin.kind === "proxied" ? origin.login : null;
		if (decision.reason === "host-not-allowed") detail = origin.host;
		console.warn(
			`Refused ${req.method} ${req.originalUrl}: ${decision.reason}${
				detail ? ` (${detail})` : ""
			}`,
		);
		res.status(403).json({
			error: {
				code: "ACCESS_DENIED",
				message: DENIAL_MESSAGES[decision.reason],
			},
		});
	};
}

// Methods that never change state. Every other method is treated as a write, so
// a mutating endpoint is gated as soon as it exists rather than once someone
// remembers to list it.
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The host and port an `Origin` names, or null for `null` and the unparseable. */
function originHost(origin: string): string | null {
	try {
		return new URL(origin).host;
	} catch {
		return null;
	}
}

/**
 * Returns what shows that a write did not come from Rift's own origin, such as
 * `sec-fetch-site: cross-site`, or null when nothing does. A browser sends
 * `Sec-Fetch-Site` with every request to an HTTPS or loopback address, and no
 * page can set it. Only `same-origin` passes. `same-site` is no better than
 * `cross-site`, since `ts.net` is a public suffix and every machine in a
 * tailnet is same-site with every other, and `none` marks a request the user
 * started directly, such as by typing an address, which is never a write. A
 * browser that predates the header, or one reaching Rift over plain HTTP at an
 * address other than loopback, sends no `Sec-Fetch-Site`, but sends `Origin`
 * with a cross-origin POST, so without `Sec-Fetch-Site`, the origin's host
 * and port must match `Host`. A request with neither came from something
 * other than a browser, such as curl or a script on this machine.
 */
export function crossOriginSign(headers: IncomingHttpHeaders): string | null {
	const site = headerValue(headers["sec-fetch-site"]);
	if (site !== null) {
		return site === "same-origin" ? null : `sec-fetch-site: ${site}`;
	}
	const origin = headerValue(headers.origin);
	if (origin === null) return null;
	const host = headerValue(headers.host);
	if (host !== null && originHost(origin) === host.toLowerCase()) return null;
	return `origin: ${origin}`;
}

/**
 * Refuses every state-changing request that a browser sent from another origin.
 * A page on another origin can make the user's browser send a write that needs
 * no CORS preflight, such as a form post, and tailscaled stamps it with the
 * user's identity like any other request from their device. So a write must
 * come from Rift's own origin, or from something other than a browser,
 * whatever body its endpoint expects.
 */
export function crossOriginGate(): RequestHandler {
	return (req, res, next) => {
		const sign = READ_METHODS.has(req.method)
			? null
			: crossOriginSign(req.headers);
		if (sign === null) {
			next();
			return;
		}
		console.warn(
			`Refused ${req.method} ${req.originalUrl}: cross-origin (${sign})`,
		);
		res.status(403).json({
			error: {
				code: "CROSS_ORIGIN_WRITE",
				message: "Rift accepts changes only from its own origin",
			},
		});
	};
}

/** Refuses every state-changing request unless writes are allowed. */
export function writeGate(allowWrites: boolean): RequestHandler {
	return (req, res, next) => {
		if (allowWrites || READ_METHODS.has(req.method)) {
			next();
			return;
		}
		console.warn(`Refused ${req.method} ${req.originalUrl}: writes disabled`);
		res.status(403).json({
			error: {
				code: "WRITES_DISABLED",
				message:
					"Rift is read-only: the server does not allow changes. " +
					"Set RIFT_ALLOW_WRITES=1 on the server to allow them.",
			},
		});
	};
}
