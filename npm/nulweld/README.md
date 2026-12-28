# nulweld

Official CLI launcher for the [Nulweld](https://nulweld.dev) zero-dependency full-stack web application framework.

[Documentation](https://nulweld.dev/docs) · [npm (`nulweld`)](https://www.npmjs.com/package/nulweld) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Report an Issue](https://github.com/subotin94/Nulweld/issues)

If Nulweld helps you ship without dependency bloat, consider giving us a **star on [GitHub](https://github.com/subotin94/Nulweld)**!

## Quick Start

```bash
npm create nulweld@latest my-app
# or
npx nulweld init my-app --preset fullstack --render ssr --yes
```

## Official `@nulweld/*` Packages

- **Frontend:** [`@nulweld/web`](https://www.npmjs.com/package/@nulweld/web), [`@nulweld/router`](https://www.npmjs.com/package/@nulweld/router), [`@nulweld/i18n`](https://www.npmjs.com/package/@nulweld/i18n), [`@nulweld/http`](https://www.npmjs.com/package/@nulweld/http), [`@nulweld/components`](https://www.npmjs.com/package/@nulweld/components), [`@nulweld/styles`](https://www.npmjs.com/package/@nulweld/styles)
- **Isomorphic:** [`@nulweld/schema`](https://www.npmjs.com/package/@nulweld/schema)
- **Backend:** [`@nulweld/server`](https://www.npmjs.com/package/@nulweld/server), [`@nulweld/orm`](https://www.npmjs.com/package/@nulweld/orm), [`@nulweld/devtools`](https://www.npmjs.com/package/@nulweld/devtools), [`@nulweld/admin`](https://www.npmjs.com/package/@nulweld/admin)
- **Tooling:** [`@nulweld/cli`](https://www.npmjs.com/package/@nulweld/cli)

Requires **Node.js `>=24.0.0`**.

> **Package manager note:** To stay strictly zero-dependency (`dependencies: {}`), `nulweld` declares `@nulweld/cli` as a `peerDependency`. npm v7+ installs peer dependencies automatically; if you use `yarn`, `pnpm`, or `npm --legacy-peer-deps` (which do not auto-install `peerDependencies`), install `@nulweld/cli` directly (`npm install -D @nulweld/cli`) or run `npx @nulweld/cli <command>`.
