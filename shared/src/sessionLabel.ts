/** The label a session's button has when `RIFT_SESSION_LABEL` is not set. */
export const DEFAULT_SESSION_LABEL = "Start session in {name}";

/**
 * Fills a session label template: every `{name}` becomes the repo's folder
 * name. The server passes the result to the session command as `{label}`, and
 * the client gives it to the button that starts the session, so both have to
 * fill it the same way.
 */
export function fillSessionLabel(template: string, folderName: string): string {
	return template.replaceAll("{name}", folderName);
}
