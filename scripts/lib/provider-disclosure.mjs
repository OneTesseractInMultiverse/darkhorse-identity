// Deliberately incorrect inputs shared by the browser and its CI observer.
// Neither one is an issued credential.
export const rejectedSecret = "deadc0de".repeat(8);
export const rejectedVerifier = "z".repeat(43);
// Both UUID client IDs and the rs_ variant end on a Base64 group boundary.
const rejectedBasicSuffix = Buffer.from(`:${rejectedSecret}`).toString(
  "base64",
);

export function containsProviderCredential(text) {
  return (
    text.includes(rejectedSecret) ||
    text.includes(rejectedVerifier) ||
    text.includes(rejectedBasicSuffix) ||
    /(?:dc|da|dr)_[0-9a-f]{64}/i.test(text) ||
    /(?:Basic|Bearer)\s+[a-z0-9._~+/=-]{32,}/i.test(text) ||
    /(?:client_secret|code_verifier)["']?\s*[:=]\s*["']?[a-z0-9._~-]{43,}/i.test(
      text,
    )
  );
}

// Compare the parsed response in memory before schema or equality assertions.
// Fresh token responses may contain new credentials, never the submitted ones.
export async function checkedResponse(request, client, secret, ...credentials) {
  const response = await request;
  const basic = Buffer.from(
    `${encodeURIComponent(client)}:${encodeURIComponent(secret)}`,
  ).toString("base64");
  const text = JSON.stringify(response);
  if (
    [secret, basic, encodeURIComponent(basic), ...credentials].some((value) =>
      text.includes(value),
    ) ||
    containsProviderCredential(JSON.stringify(response.headers ?? {})) ||
    (response.status >= 400 && containsProviderCredential(text))
  )
    throw new Error("Provider response exposed a credential.");
  return response;
}
