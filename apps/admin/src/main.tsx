import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthProvider } from "react-oidc-context";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { AuthGate } from "./AuthGate";
import "./index.css";
import { loadPublicConfig } from "./lib/api";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

const root = createRoot(document.getElementById("root")!);

loadPublicConfig()
  .then((config) => {
    const app = (
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    );
    root.render(
      <StrictMode>
        {config.authDisabled ? (
          app
        ) : (
          <AuthProvider
            authority={config.issuer ?? ""}
            client_id={config.clientId ?? ""}
            redirect_uri={`${window.location.origin}/`}
            post_logout_redirect_uri={`${window.location.origin}/`}
            scope={config.scopes}
            automaticSilentRenew
            onSigninCallback={() => window.history.replaceState({}, document.title, window.location.pathname)}
          >
            <AuthGate>{app}</AuthGate>
          </AuthProvider>
        )}
      </StrictMode>,
    );
  })
  .catch((err: Error) => {
    root.render(<p className="p-6">{err.message}</p>);
  });
