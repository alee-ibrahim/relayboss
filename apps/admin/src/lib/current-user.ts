import { createContext, useContext } from "react";

export interface CurrentUser {
  name: string;
  email: string | null;
  signOut: (() => void) | null;
}

/** The signed-in admin, set by AuthGate; null when sign-in is disabled (local development). */
export const CurrentUserContext = createContext<CurrentUser | null>(null);

export function useCurrentUser() {
  return useContext(CurrentUserContext);
}
