# example-app-cloudflare-pages

A static site served by Cloudflare Pages. It extends `jive-abstract-app-cloudflare-pages`, whose
`jive-app-cloudflare-pages` CLI builds it, deploys isolated pull-request previews to `*.pages.dev`, and publishes
`main` to production through the repository's Jive organization (`jive org <owner> on static-site-host.site`).

- `src/index.html` is the site; `bun run build` bundles it into `dist/` with Bun's HTML bundler.
- `bun run dev` keeps `package.schema.json` current so your editor validates `package.json`.
- `bun run jive:cicd:audit` checks `package.json`, `package.schema.json`, source code, and the built site.
