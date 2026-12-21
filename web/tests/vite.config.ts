import { defineConfig } from "vite";

// A shell or .env VITE_PIIRTO_PORT would redirect browser edits away
// from the temporary host chosen by each test.
export default defineConfig({ envPrefix: [] });
