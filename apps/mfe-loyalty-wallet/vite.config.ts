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
      name: "loyaltyWallet",
      dts: false,
      filename: "remoteEntry.js",
      exposes: {
        "./App": "./src/App.tsx",
      },
      shared,
    }),
  ],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
});
