import js from '@eslint/js'
import globals from 'globals'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

// No colour literal in JS or JSX: colours come from the token layer in src/index.css
// (bg-surface, text-ink, var(--hue)). The selectors match any string or template text
// that holds a hex colour (3, 4, 6 or 8 digits: 5 and 7 digit runs are not colours) or
// an rgb(, rgba(, hsl( or hsla( colour function, so className, style and chart options
// are all covered. Tests are exempt.
// A short word that happens to be valid hex, such as "#123" or "#add" in prose, still
// matches. That is accepted: write it in plain words ("number 123") instead.
const HEX = '/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\\b/'
const COLOUR_FUNCTION = '/\\b(?:rgba?|hsla?)\\(/'
const MESSAGE = 'No colour literal in code. Use a token from src/index.css (a Tailwind utility such as bg-surface or text-ink, or var(--hue)).'
export const hexBan = [HEX, COLOUR_FUNCTION].flatMap(pattern => [
  { selector: `Literal[value=${pattern}]`, message: MESSAGE },
  { selector: `TemplateElement[value.raw=${pattern}]`, message: MESSAGE },
])

// Files that still carry hex from before the token layer. Each screen's part of R5
// deletes its own lines when it moves the file to tokens, and the last part of R5
// ships with this list empty. A file here that no longer has a hex fails
// src/lib/hexBan.test.js, so a cleaned file cannot stay on the list.
export const legacyHexFiles = [
  'src/App.jsx',
  'src/components/AccountFilter.jsx',
  'src/components/ActionMenu.jsx',
  'src/components/AnnotationPanel.jsx',
  'src/components/AnnotationProgress.jsx',
  'src/components/BooksGrid.jsx',
  'src/components/CategoryPicker.jsx',
  'src/components/CategoryPill.jsx',
  'src/components/CategorySettings.jsx',
  'src/components/CategoryTypeahead.jsx',
  'src/components/CommandPalette.jsx',
  'src/components/ConfirmDialog.jsx',
  'src/components/DataSettings.jsx',
  'src/components/Delta.jsx',
  'src/components/DemoBanner.jsx',
  'src/components/EmptyState.jsx',
  'src/components/ErrorBoundary.jsx',
  'src/components/GroupCard.jsx',
  'src/components/ImportMapping.jsx',
  'src/components/InlineError.jsx',
  'src/components/Layout.jsx',
  'src/components/Modal.jsx',
  'src/components/ModelSettings.jsx',
  'src/components/NameField.jsx',
  'src/components/OtherInNote.jsx',
  'src/components/PayeeHeading.jsx',
  'src/components/PaymentLabel.jsx',
  'src/components/PeoplePicker.jsx',
  'src/components/PeriodPicker.jsx',
  'src/components/PersonNet.jsx',
  'src/components/ReasoningPanel.jsx',
  'src/components/RecurringPanel.jsx',
  'src/components/ReviewPolicies.jsx',
  'src/components/RunSummary.jsx',
  'src/components/ShortcutSheet.jsx',
  'src/components/Sidebar.jsx',
  'src/components/SortCard.jsx',
  'src/components/TagInput.jsx',
  'src/components/TaxonomyHealth.jsx',
  'src/components/TokenGate.jsx',
  'src/components/Tooltip.jsx',
  'src/components/TopBar.jsx',
  'src/components/TransactionCards.jsx',
  'src/components/TransactionTable.jsx',
  'src/components/UserRules.jsx',
  'src/contexts/ToastContext.jsx',
  'src/lib/sources.js',
  'src/pages/Dashboard.jsx',
  'src/pages/Groups.jsx',
  'src/pages/Insights.jsx',
  'src/pages/NotFound.jsx',
  'src/pages/People.jsx',
  'src/pages/ReviewQueue.jsx',
  'src/pages/Settings.jsx',
  'src/pages/Transactions.jsx',
  'src/pages/Upload.jsx',
]

export default [
  { ignores: ['dist', 'node_modules'] },
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      react,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // Count components referenced only in JSX as "used" so no-unused-vars
      // doesn't flag every imported component. (We skip the rest of the noisy
      // react ruleset - no prop-types in this codebase.)
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'off', // new JSX runtime; React import not required
      // Unused vars are real bugs (dead imports, typos), but allow deliberately
      // ignored args/catch bindings via a leading underscore.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // Deliberate best-effort swallows (`catch (_) {}`) are an intentional idiom here.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      // Off by choice: this codebase deliberately co-locates each context's hook
      // with its provider and small helpers (formatRupees, SOURCE_PILL) with
      // their component. That trips this HMR-only heuristic without any
      // correctness cost, and the noise was drowning real exhaustive-deps signal.
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    files: ['src/**/*.{js,jsx}'],
    ignores: ['src/**/*.test.{js,jsx}', 'src/test/**'],
    rules: { 'no-restricted-syntax': ['error', ...hexBan] },
  },
  // (ESLint rejects an empty files list, so the block exists only while the list does.)
  ...(legacyHexFiles.length ? [{ files: legacyHexFiles, rules: { 'no-restricted-syntax': 'off' } }] : []),
  // Test files run under vitest globals and jsdom.
  {
    files: ['**/*.test.{js,jsx}', 'src/test/**'],
    languageOptions: {
      globals: { ...globals.node, ...globals.vitest },
    },
    rules: {
      // vi.waitFor polls outside act(), so a state update it waits on logs an
      // "not wrapped in act" warning. Testing Library's waitFor wraps it.
      'no-restricted-properties': ['error', {
        object: 'vi',
        property: 'waitFor',
        message: "Use waitFor from '@testing-library/react': vi.waitFor polls outside act().",
      }],
      // A router built straight from react-router-dom lacks the future flags
      // and makes React Router warn on every test. Use src/test/router.jsx.
      'no-restricted-imports': ['error', {
        paths: [{
          name: 'react-router-dom',
          importNames: ['MemoryRouter', 'HashRouter', 'BrowserRouter'],
          message: "Import the router from the test helper (src/test/router.jsx): it sets the app's future flags.",
        }],
      }],
    },
  },
  // The helper itself is the one place that builds routers.
  {
    files: ['src/test/router.jsx'],
    rules: { 'no-restricted-imports': 'off' },
  },
]
