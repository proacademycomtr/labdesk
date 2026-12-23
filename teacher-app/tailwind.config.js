/** @type {import('tailwindcss').Config} */
module.exports = {
    // Scan markup AND renderer.js — renderer.js injects DaisyUI/Tailwind classes
    // dynamically, so they must be discoverable here or they'd be purged.
    content: ['./index.html', './renderer.js'],

    // The existing app already uses generic class names (btn, btn-primary, stats,
    // card, ...) that collide with DaisyUI components. Prefix every Tailwind/DaisyUI
    // class with `tw-` so the two styling systems never clash while we migrate.
    // Converted markup uses `tw-btn`, `tw-card`, `tw-flex`, etc.
    prefix: 'tw-',

    // We are migrating an existing, fully hand-styled app to DaisyUI page by page.
    // Tailwind's Preflight resets base element styles globally and would break the
    // pages that haven't been converted yet, so keep it OFF during the migration.
    corePlugins: {
        preflight: false
    },

    theme: {
        extend: {}
    },

    plugins: [require('daisyui')],

    daisyui: {
        // Custom "prodesk" dark theme tuned to the app's existing palette.
        themes: [
            {
                prodesk: {
                    'primary': '#5b9ef6',
                    'primary-content': '#0a0e1a',
                    'secondary': '#7c6df7',
                    'secondary-content': '#ffffff',
                    'accent': '#22c55e',
                    'accent-content': '#062012',
                    'neutral': '#1c2538',
                    'neutral-content': '#cdd6e6',
                    'base-100': '#0d1322',
                    'base-200': '#131a2b',
                    'base-300': '#1c2538',
                    'base-content': '#e8eeff',
                    'info': '#38bdf8',
                    'success': '#22c55e',
                    'warning': '#eab308',
                    'error': '#ef4444',
                    '--rounded-box': '1rem',
                    '--rounded-btn': '0.625rem',
                    '--rounded-badge': '1.9rem'
                }
            },
            {
                // Light counterpart — applied via data-theme when the header
                // toggle switches to Light, so cards/text flip to a light palette.
                'prodesk-light': {
                    'primary': '#3b82f6',
                    'primary-content': '#ffffff',
                    'secondary': '#7c6df7',
                    'secondary-content': '#ffffff',
                    'accent': '#16a34a',
                    'accent-content': '#ffffff',
                    'neutral': '#e2e8f0',
                    'neutral-content': '#0f172a',
                    'base-100': '#f6f8fc',
                    'base-200': '#ffffff',
                    'base-300': '#dbe3ef',
                    // Near-black text so even the /60–/70 opacity sub-labels stay readable.
                    'base-content': '#0b1220',
                    'info': '#0ea5e9',
                    'success': '#16a34a',
                    'warning': '#d97706',
                    'error': '#dc2626',
                    '--rounded-box': '1rem',
                    '--rounded-btn': '0.625rem',
                    '--rounded-badge': '1.9rem'
                }
            }
        ],
        // Don't let DaisyUI set global background/text on <html> during migration —
        // the existing CSS already owns that. Components still read theme variables.
        base: false,
        logs: false
    }
};
