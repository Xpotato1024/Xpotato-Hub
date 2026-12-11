export default [
  {
    files: ["apps/local-hub/**/*.mjs"],
    rules: {
      "no-restricted-syntax": ["error",
        { selector: "Literal[value=/^[?]{4,}$/]", message: "Possible collapsed text encoding" },
        { selector: "TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=/^[?]{4,}$/]", message: "Possible collapsed text encoding" },
      ],
    },
  },
  { ignores: ['**/*.test.mjs', '**/*.fixture.mjs'] },
  {
    files: ['server.mjs', 'tailnet-view.mjs', 'apps/local-hub/**/*.mjs', 'scripts/check-css-tokens.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        Buffer: 'readonly',
        TextDecoder: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        console: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        structuredClone: 'readonly',
      },
    },
    rules: {
      'no-undef': ['error', { typeof: true }],
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-func-assign': 'error',
      'no-global-assign': 'error',
      'no-import-assign': 'error',
      'no-const-assign': 'error',
    },
  },
];
