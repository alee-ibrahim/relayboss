import type { z } from "zod";
import { validationError } from "./errors";

/**
 * Hook for zValidator / OpenAPIHono: answers a failed validation with the standard 400 validation_failed
 * problem (one entry per field) instead of the raw Zod error.
 */
export function zodHook(result: { success: boolean; error?: unknown; target?: string }): void {
  if (result.success) return;
  const target = result.target === "json" || result.target === "form" ? "body" : result.target;
  throw validationError(result.error as z.ZodError, target);
}
