# Contributing to Citinet

Thanks for wanting to help. Citinet is a small, early project, so a little coordination up front saves everyone time.

## Before you start

- **Read the [vision](./docs/vision.md).** Its guiding principle is that only the front door (creating a hub, getting started) is centralized, and everything after that (data, governance, forking, federation) belongs to the community. Changes that pull data or control toward a central service will be turned down.
- **Open an issue first for anything bigger than a small fix.** Use the [templates](https://github.com/fergtech/citinet/issues/new/choose) for bugs, feature requests and help questions. Say what problem you're solving, not only what you want to build.
- **Security problems:** don't file a public issue. See [SECURITY.md](./SECURITY.md) and the note in the README.

## Setting up

```bash
npm install
npm run dev          # portal at http://localhost:5173
npm run build        # production build into dist/
npx tsc --noEmit     # type check
```

The hub API lives in `api/` and needs Postgres and S3-compatible storage. The easiest way to get a working one is to create a hub with the **Create Hub** wizard on your own machine and point the portal at it. `localhost:3001` and a hub's HTTPS address are separate browser sessions, so sign in on whichever one you're testing.

The repo map is in the [README](./README.md#for-developers).

## Making a change

1. Fork the repo and branch from `master`.
2. Keep each pull request to one concern. A bug fix and a refactor should be separate PRs.
3. Before opening the PR, make sure `npm run build` and `npx tsc --noEmit` pass. If you touched `api/`, start it and exercise the route you changed. There is no general test suite yet, so say in the PR how you checked your change. The one automated test is `edge/apps-worker/worker.test.mjs`.
4. Describe what changed and why, and include screenshots for UI changes (light and dark mode if it affects both).

## Conventions

- **Formatting:** Prettier with single quotes (`.prettierrc`).
- **Language:** TypeScript in `src/`. The hub API in `api/` is plain Node.js (ESM-style files, no build step).
- **UI:** use the existing components in `src/app/components/ui/` and the theme tokens rather than hardcoded colors. Follow how neighboring screens do it.
- **Encryption:** private content (messages, notes, files) is encrypted in the browser. Never log, send or store plaintext of it on the server, and don't weaken `src/app/utils/crypto.ts` without discussing it first.
- **Auth:** every new API route needs an explicit authorization check. If a route is public, say so in the PR.
- **Dockerfile:** `api/Dockerfile` copies `api/*.js`, so new API modules are picked up. New environment variables must be added to the compose file the wizard generates (`src/app/utils/scriptGenerator.ts`), not just `.env.example`.
- **Docs:** if you change behavior that's described in `README.md` or `docs/`, update the doc in the same PR.

## Good first contributions

- Documentation fixes and clearer wording
- Bug reports with steps to reproduce
- Accessibility and mobile-layout fixes
- Hub apps built on the [open contract](./docs/hub-apps.md)
- Testing the setup wizard on hardware and operating systems we haven't (Raspberry Pi, older Windows, macOS) and reporting what happened

## License

By contributing, you agree that your contributions are licensed under the [MIT License](./LICENSE), the same as the rest of the project.
