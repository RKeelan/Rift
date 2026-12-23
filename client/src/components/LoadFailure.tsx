import {
	noAnswerHint,
	type NoAnswerReason,
	SERVER_UNREACHABLE_MESSAGE,
} from "../serverFetch.ts";
import "./LoadFailure.css";

/**
 * Why something couldn't be loaded: no answer from the server, or "refused",
 * an answer that refused the request, whose reason the error banner shows.
 */
export type LoadFailureReason = NoAnswerReason | "refused";

/**
 * Says, in place of what couldn't be loaded, that the server couldn't be
 * reached and what to check, or that the server refused, and offers to try
 * again.
 */
export function LoadFailure({
	failure,
	what,
	onRetry,
	compact = false,
}: {
	failure: LoadFailureReason;
	// What couldn't be loaded, as in "Couldn't load repositories".
	what: string;
	onRetry: () => void;
	// Set where the failure stands in for one line, such as a commit's files.
	compact?: boolean;
}) {
	return (
		<div
			className={`load-failure${compact ? " load-failure--compact" : ""}`}
			// eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- output is for the result of a calculation
			role="status"
		>
			<div className="load-failure-text">
				{failure === "refused" ? (
					<p>Couldn't load {what}</p>
				) : (
					<>
						<p>{SERVER_UNREACHABLE_MESSAGE}</p>
						<p className="load-failure-hint">{noAnswerHint(failure)}</p>
					</>
				)}
			</div>
			<button type="button" className="load-failure-retry" onClick={onRetry}>
				Try again
			</button>
		</div>
	);
}
