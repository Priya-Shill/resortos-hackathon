import react from "@vitejs/plugin-react";
import { federation } from "@module-federation/vite";
import { defineConfig } from "vite";

const shared = {
  react: { singleton: true },
  "react/": { singleton: true },
  "react-dom": { singleton: true },
  "react-dom/": { singleton: true },
  "@ionic/react": { singleton: true },
  "@ionic/core": { singleton: true },
};

export default defineConfig({
  plugins: [
    react(),
    federation({
      name: "resortShell",
      dts: false,
      remotes: {
        loyaltyWallet: {
          type: "module",
          name: "loyaltyWallet",
          entry: "http://localhost:5174/remoteEntry.js",
        },
        showsDining: {
          type: "module",
          name: "showsDining",
          entry: "http://localhost:5175/remoteEntry.js",
        },
        playLimits: {
          type: "module",
          name: "playLimits",
          entry: "http://localhost:5176/remoteEntry.js",
        },
      },
      shared,
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
});
