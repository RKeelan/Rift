import type { ClientRequest, IncomingMessage } from "node:http";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig } from "vite";
// Vite leaves a package imported by its config to Node, which cannot load the
// shared workspace's source, so the header set is imported by path.
import { SECURITY_HEADERS } from "../shared/src/securityHeaders.ts";
import { foldHeadersIntoRevision } from "./src/pageRevision.ts";

// Rift is served under a sub-path so the tailnet host's root stays free for
// other services. `tailscale serve --set-path` strips the prefix before
// forwarding, so the server still sees "/" — only the browser-facing URLs and
// the dev proxy need to know about it.
const BASE_PATH = "/rift";
const BASE = `${BASE_PATH}/`;

// The API trusts a request with no proxy headers as coming from this machine.
// The dev server listens on every interface, so a request from another device
// must not reach the API looking local: drop any identity headers it brought
// and mark it as forwarded, and the API refuses it as it would any proxied
// request without an allowed Tailscale login.
function markRemoteRequest(proxyReq: ClientRequest, req: IncomingMessage) {
	const address = req.socket.remoteAddress ?? "";
	if (
		address === "::1" ||
		address.startsWith("127.") ||
		address.startsWith("::ffff:127.")
	) {
		return;
	}
	for (const name of proxyReq.getHeaderNames()) {
		if (name.startsWith("tailscale-")) proxyReq.removeHeader(name);
	}
	proxyReq.setHeader("x-forwarded-for", address || "unknown");
}

export default defineConfig({
	base: BASE,
	plugins: [
		react(),
		VitePWA({
			registerType: "autoUpdate",
			workbox: {
				clientsClaim: true,
				skipWaiting: true,
				runtimeCaching: [
					{
						urlPattern: /\/assets\/.*/,
						handler: "CacheFirst",
						options: {
							cacheName: "static-assets",
							expiration: { maxEntries: 100, maxAgeSeconds: 30 * 24 * 60 * 60 },
						},
					},
				],
				// API requests are never routed or cached: an answer must be
				// current, and sw-api.js keeps them away from the worker.
				importScripts: ["sw-api.js"],
				navigateFallback: `${BASE}index.html`,
				// Folds the page's headers into its revision, so that a change to
				// them reaches installed apps.
				manifestTransforms: [
					foldHeadersIntoRevision("index.html", SECURITY_HEADERS),
				],
			},
			manifest: {
				name: "Rift",
				short_name: "Rift",
				description: "Mobile-first coding agent frontend",
				theme_color: "#121212",
				background_color: "#121212",
				display: "standalone",
				start_url: BASE,
				scope: BASE,
				icons: [
					{
						src: `${BASE}icon-192.png`,
						sizes: "192x192",
						type: "image/png",
						purpose: "any",
					},
					{
						src: `${BASE}icon-512.png`,
						sizes: "512x512",
						type: "image/png",
						purpose: "any",
					},
					{
						src: `${BASE}icon-192-maskable.png`,
						sizes: "192x192",
						type: "image/png",
						purpose: "maskable",
					},
					{
						src: `${BASE}icon-512-maskable.png`,
						sizes: "512x512",
						type: "image/png",
						purpose: "maskable",
					},
				],
			},
		}),
	],
	server: {
		host: "0.0.0.0",
		proxy: {
			// Mirrors what `tailscale serve --set-path` does in production, so a
			// base-path mistake shows up in dev rather than only on a phone.
			[`${BASE_PATH}/api`]: {
				target: "http://localhost:13000",
				changeOrigin: true,
				ws: true,
				rewrite: (path: string) =>
					path.replace(new RegExp(`^${BASE_PATH}`), ""),
				configure: (proxy) => {
					proxy.on("proxyReq", markRemoteRequest);
					proxy.on("proxyReqWs", markRemoteRequest);
				},
			},
		},
	},
});
