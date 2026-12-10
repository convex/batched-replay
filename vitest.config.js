import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "edge-runtime",
    // Oracles take ~25 minutes, so they run on their own: npm run test:oracles
    exclude: [...configDefaults.exclude, "**/*.oracle.test.ts"],
    typecheck: {
      tsconfig: "./tsconfig.test.json",
    },
  },
});
