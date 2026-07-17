import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Dev mode: Vite serves the UI on 127.0.0.1:5173 and proxies /api to the
// Fastify server on 127.0.0.1:4317, so the browser only ever talks to one
// local origin and CORS stays disabled (see docs/ARCHITECTURE.md).
// AGENT_SKILL_HUB_API_PORT moves both the API and the proxy when 4317 is
// taken (it is also the default OTLP gRPC port, so collisions are common).
const apiPort = Number(process.env.AGENT_SKILL_HUB_API_PORT ?? "4317");

export default defineConfig({
  root: "src/web",
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      // Scoped to /api/v1 so web source modules under src/web/api/ (served as
      // /api/*.ts by Vite) never hit the proxy.
      "/api/v1": {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
  },
});
