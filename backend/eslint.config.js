// ESLint flat config for the API (Node 24, Express 5, ES modules). Correctness rules only — no formatting rules.
import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  {
    files: ["**/*.js"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node },
  },
  // Browser tests run some code inside the page (page.evaluate, addInitScript), where browser globals exist.
  { files: ["test/**/*.js"], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
