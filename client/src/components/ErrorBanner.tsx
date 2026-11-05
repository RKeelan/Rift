import { X } from "lucide-react";
import {
	type ReactNode,
	createContext,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";

interface ErrorBannerContextValue {
	// Reports a failure, as of a write, which always reaches the banner.
	showError: (message: string) => void;
	// Reports the failure of a read, which matters only while its result would
	// be on screen.
	showReadError: (message: string) => void;
}

const ErrorBannerContext = createContext<ErrorBannerContextValue>({
	showError: () => {},
	showReadError: () => {},
});

export function useErrorBanner() {
	return useContext(ErrorBannerContext);
}

export function ErrorBannerProvider({ children }: { children: ReactNode }) {
	const [errors, setErrors] = useState<{ id: number; message: string }[]>([]);
	const nextId = useRef(0);

	const showError = useCallback((message: string) => {
		const id = nextId.current++;
		setErrors((prev) => [...prev, { id, message }]);
		setTimeout(() => {
			setErrors((prev) => prev.filter((e) => e.id !== id));
		}, 8000);
	}, []);

	const dismiss = useCallback((id: number) => {
		setErrors((prev) => prev.filter((e) => e.id !== id));
	}, []);

	return (
		<ErrorBannerContext value={{ showError, showReadError: showError }}>
			{errors.length > 0 && (
				<div className="error-banner-container">
					{errors.map((error) => (
						<div key={error.id} className="error-banner" role="alert">
							<span className="error-banner-message">{error.message}</span>
							<button
								className="error-banner-dismiss"
								onClick={() => dismiss(error.id)}
								aria-label="Dismiss error"
								type="button"
							>
								<X size={16} />
							</button>
						</div>
					))}
				</div>
			)}
			{children}
		</ErrorBannerContext>
	);
}

/**
 * The banner as seen from inside a repo's tab. While the tab is out of sight,
 * a read's failure is no news to someone looking at another repo, since the tab
 * reads again as it comes back, and a write's failure names its repo, since the
 * banner floats over the other repo's screen.
 */
export function RepoErrorBanner({
	repoName,
	onScreen,
	children,
}: {
	repoName: string;
	onScreen: () => boolean;
	children: ReactNode;
}) {
	const { showError } = useErrorBanner();
	const value = useMemo<ErrorBannerContextValue>(
		() => ({
			showError: (message) =>
				showError(onScreen() ? message : `${repoName}: ${message}`),
			showReadError: (message) => {
				if (onScreen()) showError(message);
			},
		}),
		[showError, repoName, onScreen],
	);
	return <ErrorBannerContext value={value}>{children}</ErrorBannerContext>;
}
