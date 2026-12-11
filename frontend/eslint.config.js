// ESLint flat config for the website (React 19 + Vite). Correctness rules only — no formatting rules.
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";

export default [
  { ignores: ["dist/"] },
  js.configs.recommended,
  {
    files: ["**/*.{js,jsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { "react-hooks": reactHooks, "react-refresh": reactRefresh },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      // Only affects hot reload during development, so it warns instead of failing CI.
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
    },
  },
  // Vite's own config runs in Node.
  { files: ["vite.config.js", "eslint.config.js"], languageOptions: { globals: globals.node } },
];
