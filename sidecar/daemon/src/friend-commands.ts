export type FriendCommand = { kind: 'collab' | 'private'; text: string };

/**
 * `!協作 <question>` asks the friend's Muse too; `!私密 <text>` keeps a message away from it.
 * Like music commands, CJK names may be followed directly by the text; ASCII ones need a space.
 */
export function parseFriendCommand(content: string): FriendCommand | null {
  const m = /^[!！]\s*(?:(協作|协作)|(私密)|(collab|private)(?=\s|$))\s*([\s\S]*)$/i.exec(content.trim());
  if (!m) return null;
  const kind = m[1] || m[3]?.toLowerCase() === 'collab' ? 'collab' : 'private';
  return { kind, text: m[4].trim() };
}
