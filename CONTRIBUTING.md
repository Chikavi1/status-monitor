# Contributing

Thank you for helping improve Status Monitor.

## Setup

Use Node.js 22.19.0 or later. Follow the [quick start](README.md#quick-start) to install dependencies and copy the example configuration files. Use your own test services and Cloudflare resources; never use another person's namespace without permission.

```bash
npm test
npm run deploy:check
```

The second command is a local dry run, not a deployment. It does not validate remote resource access.

## Changes

- Keep changes focused and add tests for behavior changes.
- Preserve the public API and status names. Keep the clean D1 schema separate from installation-specific data imports.
- Use modern JavaScript supported by the Workers runtime and structured JSON logs.
- Use local mocks in tests instead of real external services.
- Document configuration, operational, and API changes.
- Do not commit credentials, personal resource IDs, private configuration, or sensitive logs. Only commit the example configuration files.
- Never commit personal KV import tools or data exports. Test D1 schema changes and rollback compatibility without touching production.

Before opening a pull request, run the relevant tests and describe the problem, solution, and operational impact.
