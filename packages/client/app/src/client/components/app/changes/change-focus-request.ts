export function focusPathForRequest(
  requestId: number | undefined,
  consumedRequestId: number | undefined,
  focusPath: string | undefined,
  availablePaths: readonly string[],
): string | undefined {
  if (!requestId || requestId === consumedRequestId || !focusPath) return undefined;
  return availablePaths.includes(focusPath) ? focusPath : undefined;
}
