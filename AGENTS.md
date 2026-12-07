# AGENTS.md

`@ai-ecoverse/pi-durable-extras`: durable-native extensions for pi-durable, shared by slicc-agent and helix-opspile. README.md is the spec; keep it exact.

- Node >= 24, ESM TypeScript in `src/`, built per file (no bundling) into `dist/` plus `.d.ts` by `build.mjs`.
- `@earendil-works/pi-durable` is a peer dependency (`^1.6.1`). Nothing else at runtime: no Node, Cloudflare or browser APIs in `src/`.
- No comments in any file. Only README.md and AGENTS.md as docs.
- Unit tests live in the gitignored `test/unit/` and cover every changed line of `src/`. Integration tests in `test/integration/` run the built `dist/` through public exports with pi's faux provider, never a real LLM; every fix adds one. CI runs them against pi-durable 1.6.1 and the latest.
- `npm run lint` (`slicc-lint`), `npm run build` and `npm test` must pass. Conventional commits.
