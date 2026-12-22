import type { ChannelCategory, JoinedGuild } from "./types.ts";

export interface PublicChannelIssue {
  kind: "guild" | "category";
  message: string;
}

/**
 * 找出誤填到「公開頻道」的伺服器 ID 或類別 ID：訊息只會帶實際頻道的 ID，這兩種永遠不會觸發。
 * 認不出來的 ID 回傳 null（可能是 Bot 看不到的頻道，或背景服務尚未回報類別）。
 */
export function checkPublicChannelId(
  id: string,
  joinedGuilds: ReadonlyArray<Pick<JoinedGuild, "id" | "name">>,
  allowedGuildIds: readonly string[],
  categories: readonly ChannelCategory[]
): PublicChannelIssue | null {
  const guild = joinedGuilds.find((g) => g.id === id);
  if (guild || allowedGuildIds.includes(id)) {
    const label = guild?.name ? `「${guild.name}」的` : "";
    return {
      kind: "guild",
      message: `${id} 是${label}伺服器 ID，不是頻道 ID。請對頻道名稱按右鍵 → 複製頻道 ID。`,
    };
  }
  const category = categories.find((c) => c.id === id);
  if (category) {
    return {
      kind: "category",
      message: `${id} 是類別「${category.name}」的 ID，底下的頻道不會一起開放。請對類別底下的每個頻道分別按右鍵 → 複製頻道 ID。`,
    };
  }
  return null;
}
