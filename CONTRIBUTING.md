# Contributing

Use Node.js 22 or newer and read [AGENTS.md](AGENTS.md). Start with `npm ci`, then run `npm run check`, `npm test` and `npm run test:soak`. Use loopback test doubles for HTTP and inject a fake Slack transport. Keep real credentials, production logs and local state out of issues and commits.

Keep each change focused. Explain why it helps operators, include a regression test and update both language editions and .env.example when behavior changes. Use English for code and pull requests.
