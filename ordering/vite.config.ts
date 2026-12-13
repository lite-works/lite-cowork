import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  // Mini Apps serves the page at /miniapps/ordering/ and aliases /ordering/
  // to this build so existing absolute asset URLs work in standalone too.
  base: "/ordering/",
  plugins: [react()],
  server: { host: "127.0.0.1" },
});
