/** 檔案傳送錯誤碼的說明；不在表內的（例如 http_502、discord_40005）只顯示原始代碼。 */
const LABELS = new Map<string, string>([
  ["dm_closed", "無法私訊你"],
  ["file_missing", "中繼上找不到檔案"],
  ["file_mismatch", "檔案不完整或不一致"],
  ["invalid_files", "檔案不符合限制"],
  ["invalid_text", "文字是空的或太長"],
  ["expired", "超過 24 小時未送出"],
  ["interrupted", "傳送途中程式關閉"],
  ["timeout", "Discord 沒有及時回應"],
  ["network_error", "傳送途中連線中斷"],
  ["rate_limited", "Discord 限制傳送頻率"],
  ["truncated_response", "Discord 回應不完整"],
  ["malformed_response", "Discord 回應不完整"],
  ["missing_token", "沒有 Bot Token"],
  ["internal", "程式內部錯誤"],
  ["owner_declined", "你選擇不要送"],
  ["approval_expired", "超過 12 小時沒有確認"],
  ["owner_dm_closed", "無法私訊你，不能請你確認"],
  // 檢查結果的類別，與確認訊息用同一套名稱。
  ["pii_secret", "疑似金鑰或密碼"],
  ["pii_card", "信用卡號"],
  ["pii_tw_id", "身分證字號"],
  ["custom_keyword", "你設定的敏感詞"],
  ["gps", "照片位置"],
  ["pii_email", "Email"],
  ["pii_phone", "電話號碼"],
  ["media", "圖片或影音，無法檢查內容"],
  ["images_inside", "文件裡有圖片，無法檢查圖片內容"],
  ["unreadable", "有檔案無法檢查"],
  ["other_person_file", "和你或別人的檔案相同"],
]);

export function deliveryErrorLabel(code: string, guest = false): string | null {
  if (guest && code === "dm_closed") return "對方不收私訊";
  return LABELS.get(code) ?? null;
}
