import { useCallback, useEffect, useRef } from "react";
import { useErrorBanner } from "../components/ErrorBanner.tsx";
import {
	NoAnswerError,
	type NoAnswerReason,
	serverFetch,
} from "../serverFetch.ts";

export interface ApiError {
	code: string;
	message: string;
}

interface ApiErrorEnvelope {
	error: ApiError;
}

function isApiErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
	return (
		typeof value === "object" &&
		value !== null &&
		"error" in value &&
		typeof (value as ApiErrorEnvelope).error === "object" &&
		typeof (value as ApiErrorEnvelope).error.code === "string" &&
		typeof (value as ApiErrorEnvelope).error.message === "string"
	);
}

export function useApi() {
	const { showReadError: showError } = useErrorBanner();
	const abortControllers = useRef<AbortController[]>([]);

	useEffect(() => {
		const controllers = abortControllers;
		return () => {
			for (const controller of controllers.current) {
				controller.abort();
			}
		};
	}, []);

	// A failure shows in the error banner unless the request is silent. One
	// with no answer from the server shows there only when the caller doesn't
	// take it through onUnreachable, as a screen does that says so in place.
	const request = useCallback(
		async <T>(
			url: string,
			options?: RequestInit & {
				silent?: boolean;
				onError?: (error: { status: number; code?: string }) => void;
				onUnreachable?: (reason: NoAnswerReason) => void;
			},
		): Promise<T | null> => {
			const { silent, onError, onUnreachable, ...fetchOptions } = options ?? {};
			const controller = new AbortController();
			abortControllers.current.push(controller);

			try {
				const headers: Record<string, string> = {
					...(fetchOptions.headers as Record<string, string>),
				};
				if (fetchOptions.body) {
					headers["Content-Type"] ??= "application/json";
				}

				const response = await serverFetch(url, {
					...fetchOptions,
					// A caller's own signal, such as a timeout, aborts the request too.
					signal: fetchOptions.signal
						? AbortSignal.any([controller.signal, fetchOptions.signal])
						: controller.signal,
					headers,
				});

				if (!response.ok) {
					const body = await response.json().catch(() => null);
					const errorMessage = isApiErrorEnvelope(body)
						? body.error.message
						: `Request failed (${response.status})`;
					onError?.({
						status: response.status,
						code: isApiErrorEnvelope(body) ? body.error.code : undefined,
					});
					if (!silent) {
						showError(errorMessage);
					}
					return null;
				}

				return (await response.json()) as T;
			} catch (err) {
				if (err instanceof DOMException && err.name === "AbortError") {
					return null;
				}
				if (err instanceof NoAnswerError && onUnreachable) {
					onUnreachable(err.reason);
					return null;
				}
				if (!silent) {
					showError(err instanceof Error ? err.message : "Network error");
				}
				return null;
			} finally {
				abortControllers.current = abortControllers.current.filter(
					(c) => c !== controller,
				);
			}
		},
		[showError],
	);

	return { request };
}
