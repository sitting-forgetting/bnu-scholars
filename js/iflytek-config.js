/* 对外发布版占位：不存放任何密钥（由 scripts/deploy_github_pages.sh 生成）。
 * sparkRelay 只填 Cloudflare Worker 的公网地址（中转在 Worker 里存星火 key），
 * 语音（TTS/IAT）需要讯飞 appId/apiKey/apiSecret，线上本地一律不填，入口自动隐藏。 */
window.IFLYTEK = { sparkRelay: "https://bnu-spark.zhaoxingz886.workers.dev/api/spark" };
