import tseslint from "typescript-eslint";

export default tseslint.config(
    {
        ignores: ["node_modules/", "plans/", "extension/", "*.config.js"],
    },
    {
        files: ["src/**/*.ts", "test/**/*.ts"],
        extends: [tseslint.configs.recommended],
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: "module",
        },
        rules: {
            "@typescript-eslint/no-unused-vars": [
                "error",
                { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
            ],
            "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
            "no-console": "off",
            "no-constant-condition": "warn",
            "no-debugger": "error",
            "no-duplicate-imports": "off",
            "@typescript-eslint/no-duplicate-type-constituents": "off",
            "no-var": "error",
            "prefer-const": "error",
            eqeqeq: ["error", "always", { null: "ignore" }],
        },
    },
);
