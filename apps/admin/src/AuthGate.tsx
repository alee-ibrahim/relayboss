import type { ReactNode } from "react";
import { useAuth } from "react-oidc-context";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { setAccessToken } from "@/lib/api";

/** Shows a sign-in card until the OIDC provider returns a token. */
export function AuthGate({ children }: { children: ReactNode }) {
  const auth = useAuth();
  setAccessToken(auth.user?.access_token ?? null);

  if (auth.isLoading) return null;
  if (auth.isAuthenticated) return children;

  return (
    <div className="flex min-h-svh items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>RelayBoss</CardTitle>
          <CardDescription>Sign in to manage templates, apps and message logs.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {auth.error && (
            <Alert variant="destructive">
              <AlertTitle>Sign-in failed</AlertTitle>
              <AlertDescription>{auth.error.message}</AlertDescription>
            </Alert>
          )}
          <Button onClick={() => void auth.signinRedirect()}>Sign in</Button>
        </CardContent>
      </Card>
    </div>
  );
}
