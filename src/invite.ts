/** Discord 邀請連結（精確帶入 scope=bot 與 integration_type=0，避免 No scopes were provided）。 */
export const INVITE_PERMISSIONS_TEXT = 68608;
export const INVITE_PERMISSIONS_TEXT_VOICE = 3214336;

export function buildInviteUrl(
  clientId: string,
  permissions: typeof INVITE_PERMISSIONS_TEXT | typeof INVITE_PERMISSIONS_TEXT_VOICE
): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(
    clientId
  )}&permissions=${permissions}&integration_type=0&scope=bot`;
}
