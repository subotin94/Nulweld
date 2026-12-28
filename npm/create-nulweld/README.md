# create-nulweld

Create a new [Nulweld](https://nulweld.dev) workspace (`fullstack`, `frontend`, `backend`, or `empty`) with a single command.

[Documentation](https://nulweld.dev/docs) · [npm (`create-nulweld`)](https://www.npmjs.com/package/create-nulweld) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Report an Issue](https://github.com/subotin94/Nulweld/issues)

Enjoying zero-dependency full-stack DX? Give Nulweld a **star on [GitHub](https://github.com/subotin94/Nulweld)**!

## Usage

```bash
npm create nulweld@latest my-app
```

Or non-interactively:

```bash
npm create nulweld@latest my-app -- --preset fullstack --render ssr --yes
npm create nulweld@latest my-web -- --preset frontend --yes
npm create nulweld@latest my-api -- --preset backend --yes
```

Requires **Node.js `>=24.0.0`**. Delegates directly to [`@nulweld/cli`](https://www.npmjs.com/package/@nulweld/cli).

> **Package manager note:** To stay strictly zero-dependency (`dependencies: {}`), `create-nulweld` declares `@nulweld/cli` as a `peerDependency`. npm v7+ installs peer dependencies automatically; if you use `yarn create nulweld`, `pnpm create nulweld`, or `npm --legacy-peer-deps` (which do not auto-install `peerDependencies`), install `@nulweld/cli` directly or run `npx @nulweld/cli init my-app`.
