export type ErrorDetail = Record<string, unknown>;

export class AppError extends Error {
  readonly code: string;
  readonly detail?: ErrorDetail;

  constructor(code: string, message: string, detail?: ErrorDetail) {
    super(message);
    this.name = "AppError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export function asAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) return new AppError("INTERNAL", error.message);
  return new AppError("INTERNAL", String(error));
}

/** Internal CLI serialization. Retain the error classification when its optional diagnostics overflow. */
export function formatCliError(command: string, error: AppError, byteLimit: number): string {
  const body = { code: error.code, message: error.message, detail: error.detail };
  const text = `${JSON.stringify({ ok: false, command, error: body }, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") <= byteLimit) return text;
  const summary = { code: error.code, message: "Error details exceed the CLI output limit." };
  return `${JSON.stringify({ ok: false, command: command.slice(0, 64), error: summary }, null, 2)}\n`;
}
