import { ErrorBannerProvider } from "./components/ErrorBanner.tsx";
import { SessionProvider } from "./contexts/SessionContext.tsx";
import { SessionShell } from "./components/SessionShell.tsx";
import "./App.css";
import "./components/ErrorBanner.css";

export function App() {
	return (
		<ErrorBannerProvider>
			<SessionProvider>
				<SessionShell />
			</SessionProvider>
		</ErrorBannerProvider>
	);
}
