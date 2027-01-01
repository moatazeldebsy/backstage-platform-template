// Checks for scaffolder inputs that end up in a command or a manifest. The
// template's own patterns are no protection: any signed-in user can register a
// template that calls the same action.

export const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Throws if `value` is not a string that matches the whole `pattern`. */
export function assertInput(field: string, value: unknown, pattern: RegExp): void {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Invalid ${field} ${JSON.stringify(value)}: it must match ${pattern}.`);
  }
}
