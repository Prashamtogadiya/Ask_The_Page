import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

function escapeNoncharacters() {
  // Escape ONLY Unicode noncharacters (U+FDD0–FDEF, U+xFFFE/xFFFF incl. astral ones as surrogate
  // pairs) — the characters Chrome's UTF-8 check rejects. They can't be identifier characters, so
  // they only occur in strings/regexes, where \uXXXX escapes are always equivalent.
  // (Escaping ALL non-ASCII breaks bundles that use e.g. "𝛿" as a bare property name.)
  const hex = (u: number) => '\\u' + u.toString(16).padStart(4, '0');
  const escape = (code: string) =>
    code.replace(/(\\*)([\ufdd0-\ufdef\ufffe\uffff]|[\ud800-\udbff][\udffe\udfff])/g, (_m, slashes: string, ch: string) => {
      // `\X` (identity escape, odd number of backslashes) means just X → drop that backslash first
      const keep = slashes.length % 2 === 1 ? slashes.slice(1) : slashes;
      return keep + [...Array(ch.length).keys()].map((i) => hex(ch.charCodeAt(i))).join('');
    });
  return {
    name: 'askthepage:escape-noncharacters',
    enforce: 'post' as const,
    generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string }>) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' && file.code) file.code = escape(file.code);
      }
    },
  };
}

// Public half of the extension key. It pins the extension ID to
// nnkgigimiomkacioionclchigpjmhoki so the backend can allow exactly this origin.
// (Public key, safe to commit. The private key stays in .keys/, which is git-ignored.)
const MANIFEST_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtW6xXm+UBIfL13X3S0aYhN8duX2g2NYc18jUWTPTjMYcqnT/xQsqk5KKq6Z2wllGtAbr7Jw+alrPG6KWKBymhXBRXi+p2zMzpyg3h13uK8AnVGa4/JDHFXYfX0IlfptfNT2DuwKv8Sx7LglQL1G1rbHdmdxDFN027ys0deC5T8qGd1tV6QoFETXvKAFy83SzLvOXeGe97kj1zcs/Gnd1pbJjfeHcUk/LMo3G6mwf0jgkEs2kOwYEejTYl43eKZ1OxfLzVgMWhA8pa7+M2rm8GPm34oYrFmZrqlreX5Lt8gs6C4q6k9a5DDDYbXBBfkpujgu6SZWRejAo+9hPq0C/VQIDAQAB';

// See https://wxt.dev/api/config.html
export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  // Chrome refuses to inject script files containing Unicode "noncharacters" (e.g. a raw U+FFFF
  // inside a library regex): "Could not load file … It isn't UTF-8 encoded".
  vite: () => ({ plugins: [tailwindcss(), escapeNoncharacters()] }),
  manifest: ({ mode }) => ({
    name: 'AskThePage',
    description: 'Ask questions about any web page and get answers with citations.',
    key: MANIFEST_KEY,
    permissions: ['sidePanel', 'storage', 'tabs', 'scripting', 'activeTab', 'contextMenus', 'favicon'],
    host_permissions: [
      'http://127.0.0.1:8000/*',
      'http://localhost:8000/*',
      // the end-to-end test build (`wxt build --mode e2e`): its fake backend (.env.e2e), and page access granted up
      // front, because a test can't click Chrome's permission prompt
      ...(mode === 'e2e' ? ['http://127.0.0.1:8787/*', '<all_urls>'] : []),
    ],
    optional_host_permissions: ['<all_urls>'],
    action: { default_title: 'Ask this page' },
    // a keyboard shortcut for the toolbar button, which opens the panel (background.ts: openPanelOnActionClick).
    // People can change it at chrome://extensions/shortcuts.
    commands: {
      _execute_action: { suggested_key: { default: 'Alt+Shift+A' }, description: 'Open AskThePage' },
    },
  }),
});
