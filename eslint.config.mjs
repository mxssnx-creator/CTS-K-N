import { createRequire } from "node:module"
import tsPlugin from "@typescript-eslint/eslint-plugin"
import tsParser from "@typescript-eslint/parser"

const require = createRequire(import.meta.url)
// The hooks plugin ships with eslint-config-next and is not a direct dependency.
const reactHooks = createRequire(require.resolve("eslint-config-next"))("eslint-plugin-react-hooks")

/**
 * Rules that point at code which does not do what it says. Style is left to the
 * author; type errors are `pnpm typecheck`.
 */
const defectRules = Object.fromEntries([
  "for-direction",
  "getter-return",
  "no-async-promise-executor",
  "no-class-assign",
  "no-compare-neg-zero",
  "no-cond-assign",
  "no-const-assign",
  "no-constant-binary-expression",
  "no-dupe-args",
  "no-dupe-class-members",
  "no-dupe-else-if",
  "no-dupe-keys",
  "no-duplicate-case",
  "no-empty-pattern",
  "no-ex-assign",
  "no-fallthrough",
  "no-func-assign",
  "no-global-assign",
  "no-import-assign",
  "no-invalid-regexp",
  "no-irregular-whitespace",
  "no-new-native-nonconstructor",
  "no-obj-calls",
  "no-self-assign",
  "no-self-compare",
  "no-setter-return",
  "no-shadow-restricted-names",
  "no-sparse-arrays",
  "no-this-before-super",
  "no-unexpected-multiline",
  "no-unreachable",
  "no-unreachable-loop",
  "no-unsafe-negation",
  "no-unsafe-optional-chaining",
  "no-unused-private-class-members",
  "no-useless-backreference",
  "no-useless-catch",
  "no-with",
  "use-isnan",
  "valid-typeof",
].map((rule) => [rule, "error"]))

// ESLint 9 flat config. TypeScript/TSX files use the project-independent
// parser so linting also works during clean installs.
export default [
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      ".next-*/**",
      ".open-next/**",
      ".wrangler/**",
      "coverage/**",
      "dist/**",
      // Third-party and generated snapshots, kept as they were received.
      "vendor/**",
      "docs/**",
      "reports/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    // Registered so existing inline disable comments resolve.
    plugins: { "@typescript-eslint": tsPlugin, "react-hooks": reactHooks },
    rules: { ...defectRules, "no-constant-condition": ["error", { checkLoops: false }] },
  },
  {
    files: ["{app,components,hooks,lib}/**/*.tsx", "hooks/**/*.ts"],
    rules: { "react-hooks/rules-of-hooks": "error" },
  },
]
