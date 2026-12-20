import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

function prioritizeEntryStylesheet(): Plugin {
  return {
    name: "noor-prioritize-entry-stylesheet",
    apply: "build" as const,
    enforce: "post" as const,
    generateBundle(_options, bundle) {
      const htmlAsset = bundle["index.html"];
      if (!htmlAsset || htmlAsset.type !== "asset" || typeof htmlAsset.source !== "string") return;

      const stylesheet = htmlAsset.source.match(/<link\s+rel="stylesheet"\s+crossorigin\s+href="([^"]+\.css)"\s*\/?\s*>/i);
      if (!stylesheet) this.error("Expected Vite's generated entry stylesheet link in index.html");

      const href = stylesheet[1];
      const links = `<link rel="preload" as="style" href="${href}" crossorigin fetchpriority="high" />\n    <link rel="stylesheet" href="${href}" crossorigin media="print" onload="this.media='all'" />`;
      let html = htmlAsset.source.replace(stylesheet[0], "");
      const fontsIndex = html.indexOf('<link href="https://fonts.googleapis.com');
      const insertAt = fontsIndex >= 0 ? fontsIndex : html.indexOf("</head>");
      if (insertAt < 0) this.error("Expected a closing head tag in generated index.html");
      html = `${html.slice(0, insertAt)}${links}\n    ${html.slice(insertAt)}`;
      htmlAsset.source = html;
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(() => ({
  server: {
    host: "::",
    port: 8080,
  },
  plugins: [react(), prioritizeEntryStylesheet()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    // Prevent duplicate React instances
    dedupe: ["react", "react-dom", "react/jsx-runtime"],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          // Vendor chunks for better caching
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-ui': ['framer-motion', '@radix-ui/react-dialog', '@radix-ui/react-dropdown-menu'],
          'vendor-data': ['@tanstack/react-query', '@supabase/supabase-js'],
        },
      },
    },
    // Optimize chunk size
    chunkSizeWarningLimit: 1000,
  },
}));
