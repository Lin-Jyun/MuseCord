/** 檔案傳送錯誤碼的說明；不在表內的（例如 http_502、discord_40005）只顯示原始代碼。 */
const LABELS = new Map<string, string>([
  ["dm_closed", "無法私訊你"],
  ["file_missing", "中繼上找不到檔案"],
  ["file_mismatch", "檔案不完整或不一致"],
  ["invalid_files", "檔案不符合限制"],
  ["expired", "超過 24 小時未送出"],
  ["interrupted", "傳送途中程式關閉"],
  ["timeout", "Discord 沒有及時回應"],
  ["network_error", "傳送途中連線中斷"],
  ["rate_limited", "Discord 限制傳送頻率"],
  ["truncated_response", "Discord 回應不完整"],
  ["malformed_response", "Discord 回應不完整"],
  ["missing_token", "沒有 Bot Token"],
  ["internal", "程式內部錯誤"],
  ["pii_secret", "疑似含有金鑰或卡號"],
]);

export function deliveryErrorLabel(code: string): string | null {
  return LABELS.get(code) ?? null;
}
