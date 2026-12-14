import type { AdoConnectionData } from "./types";

/** Azure identity IDs are GUIDs; the nil GUID does not identify an account. */
export function normalizeAzureIdentityId(id: unknown): string | null {
  return typeof id === "string" &&
    id.length === 36 &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) &&
    id !== "00000000-0000-0000-0000-000000000000"
    ? id.toLowerCase()
    : null;
}

/** Preserve the existing tracking ownership contract. */
export function authenticatedUserId(data: AdoConnectionData): string | null {
  const id = data?.authenticatedUser?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Model context additionally requires a GUID and agreement with authorization. */
export function verifiedPostingAccountId(
  data: AdoConnectionData,
): string | null {
  const id = normalizeAzureIdentityId(data?.authenticatedUser?.id);
  if (
    data?.authorizedUser !== undefined &&
    normalizeAzureIdentityId(data.authorizedUser?.id) !== id
  ) {
    return null;
  }
  return id;
}
