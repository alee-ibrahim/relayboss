import { z } from "@hono/zod-openapi";
import { API_ERRORS, errorTypeUrl, PROBLEM_CONTENT_TYPE, type ApiErrorCode } from "./errors";

export const FieldErrorSchema = z
  .object({
    field: z.string().openapi({ example: "body.to.phone" }),
    code: z.string().openapi({ example: "too_small" }),
    message: z.string().openapi({ example: "Must be at least 3 characters long." }),
  })
  .openapi("FieldError");

export const ProblemSchema = z
  .object({
    type: z.string().openapi({ description: "Link to this error in docs/errors.md" }),
    title: z.string().openapi({ description: "Short summary of the error code (always the same for a code)" }),
    status: z.number().int().openapi({ description: "HTTP status" }),
    code: z.string().openapi({ description: "Stable machine-readable error code (see docs/errors.md)" }),
    detail: z.string().openapi({ description: "What went wrong with this request" }),
    hint: z.string().openapi({ description: "What to do about it" }),
    request_id: z.string().nullable().openapi({ description: "Same as the X-Request-Id response header" }),
    errors: z.array(FieldErrorSchema).optional().openapi({ description: "Field problems (validation errors)" }),
  })
  .catchall(z.unknown())
  .openapi("Problem", {
    description: "RFC 9457 problem details (application/problem+json). Extra members depend on the code (e.g. `missing`).",
  });

/** An example problem body for the OpenAPI document. */
export function problemExample(code: ApiErrorCode, detail: string, extra: Record<string, unknown> = {}) {
  const e = API_ERRORS[code];
  return {
    type: errorTypeUrl(code),
    title: e.title,
    status: e.status,
    code,
    detail,
    hint: e.hint,
    request_id: "req_6c0c5b7e-5d4f-4a51-9a39-2f1f4a3b9c10",
    ...extra,
  };
}

/** An OpenAPI response with problem examples, one per listed code. */
export function problemResponse(description: string, examples: Array<[ApiErrorCode, string, Record<string, unknown>?]>) {
  return {
    description,
    content: {
      [PROBLEM_CONTENT_TYPE]: {
        schema: ProblemSchema,
        examples: Object.fromEntries(examples.map(([code, detail, extra]) => [code, { value: problemExample(code, detail, extra) }])),
      },
    },
  };
}
