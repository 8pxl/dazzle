// Files embedded as text (or, for fonts, as a path) by Bun's import attributes.
declare module "*.md" { const text: string; export default text; }
declare module "*.txt" { const text: string; export default text; }
declare module "*.toml" { const text: string; export default text; }
declare module "*.html" { const text: string; export default text; }
declare module "*.woff2" { const path: string; export default path; }
