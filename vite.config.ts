import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: "web/dist",
  cacheDir: ".data/vite",
  plugins: [cloudflare({ persistState: { path: ".data/vite/state" } })],
});
