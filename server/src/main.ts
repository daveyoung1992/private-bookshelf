import { createApp } from "./app.ts";

if (import.meta.main) {
  const { server, config } = createApp();
  server.listen(config.port, config.host, () => {
    console.log(`[private-bookshelf] listening on http://${config.host}:${config.port}`);
    console.log(`[private-bookshelf] TTS provider: ${config.ttsProvider}`);
    if (!config.sourceUrl) {
      console.warn("[private-bookshelf] PBS_SOURCE_URL is unset: AGPL §13 source link is missing");
    }
  });
}
