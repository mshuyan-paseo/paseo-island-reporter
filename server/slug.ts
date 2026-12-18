/** Normalize a serverId into a HA entity slug suffix: lowercase, only [a-z0-9_]. */
export function hostSlug(serverId: string): string {
  return serverId.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}
