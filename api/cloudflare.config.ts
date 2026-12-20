import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// DreamTeam Hoops API: friend codes, friends list and card trading.
// Served at https://dreamteam-hoops-api.<account>.workers.dev
export default defineConfig({
	worker: {
		name: "dreamteam-hoops-api",
		compatibilityDate: "2026-11-23",
		entrypoint,
		env: {
			DB: bindings.d1({ id: "4d70418a-4715-41d2-b5d4-be6c93d0fd08", name: "dreamteam-hoops" }),
		},
	},
});
