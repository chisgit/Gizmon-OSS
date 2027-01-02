import globals from "globals";

const rules = {
  "no-undef": "error",
  "no-unreachable": "error",
  "no-dupe-keys": "error",
  "no-dupe-args": "error",
  "no-duplicate-imports": "error",
  "no-constant-condition": ["error", {checkLoops: false}],
  "no-empty": "error",
  "no-unused-vars": ["warn", {args: "none", caughtErrors: "none"}]
};

export default [
  {ignores: ["**/node_modules/**", "releases/**", "dist/**", ".orca*/**"]},
  {files: ["**/*.{js,mjs,cjs}"], linterOptions: {noInlineConfig: true}, rules},
  {files: ["scripts/**/*.{js,mjs,cjs}", "host/**/*.{js,mjs,cjs}", "packaging/gizmon.mjs", "packaging/windows-background.mjs", "packaging/npm-cli.mjs", "packaging/setup.mjs", "eslint.config.mjs"], languageOptions: {globals: globals.node}},
  {files: ["client/__lint_app.js", "client/__lint_hosted.js"], languageOptions: {globals: globals.browser}},
  {files: ["__lint_worker.js"], languageOptions: {globals: globals.worker}}
];
