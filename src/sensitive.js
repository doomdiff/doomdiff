'use strict';
// Paths whose change deserves a look even when small. First match wins.
// Matched against repo-relative paths with forward slashes.

const RULES = [
  ['env file', /(^|\/)\.env(\.[^/]*)?$/],
  ['tsconfig', /(^|\/)(tsconfig[^/]*|jsconfig)\.json$/],
  ['CI workflow', /^\.github\/(workflows|actions)\/|(^|\/)\.gitlab-ci\.ya?ml$|^\.circleci\/|(^|\/)azure-pipelines\.ya?ml$|(^|\/)Jenkinsfile$|^\.buildkite\/|(^|\/)bitbucket-pipelines\.ya?ml$/],
  ['migration', /(^|\/)migrations?\/|(^|\/)schema\.prisma$|(^|\/)(drizzle|knexfile)(\.config)?\.[cm]?[jt]s$/],
  ['deploy config', /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|vercel\.json|netlify\.toml|fly\.toml|wrangler\.(toml|jsonc?)|render\.yaml|Procfile|app\.yaml|serverless\.ya?ml|firebase\.json|\.firebaserc|eas\.json)$|\.tf$/],
  ['build config', /(^|\/)(vite|vitest|webpack|rollup|next|nuxt|svelte|astro|babel|tsup|esbuild|metro|postcss|tailwind|remix|react-router|jest|playwright|electron-builder|turbo)\.config\.[cm]?[jt]s$|(^|\/)\.babelrc[^/]*$|(^|\/)(turbo|nx|app)\.json$|(^|\/)app\.config\.[cm]?[jt]s$|(^|\/)\.(nvmrc|node-version)$/],
  ['lint config', /(^|\/)(\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|biome\.jsonc?)$/],
  ['registry config', /(^|\/)\.(npmrc|yarnrc(\.yml)?)$/],
  ['git config', /(^|\/)\.git(ignore|attributes|modules)$|^\.husky\//],
  ['agent config', /(^|\/)(CLAUDE\.md|AGENTS\.md|\.cursorrules)$|^\.claude\/|^\.cursor\//],
];

function sensitiveCategory(p) {
  for (const [label, re] of RULES) if (re.test(p)) return label;
  return null;
}

module.exports = { sensitiveCategory, RULES };
