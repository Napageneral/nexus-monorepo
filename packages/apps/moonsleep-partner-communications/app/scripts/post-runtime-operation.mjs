// Match the cleanroom CLI budget. An interrupted write has an unknown outcome.
export async function postRuntimeOperation(url, token, operation, params) {
  const response = await fetch(`${url.replace(/\/+$/, "")}/runtime/operations/${operation}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(60_000),
  });
  const result = await response.json().catch((error) => {
    // Preserve HTTP diagnostics for non-JSON replies, but propagate transport failures.
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  return { response, result };
}
