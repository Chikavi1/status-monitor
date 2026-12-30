# Security Policy

## Supported versions

Only the main branch and latest release are actively maintained.

## Reporting a vulnerability

Please do not report vulnerabilities in public issues. Use GitHub's private vulnerability reporting if available, or contact the maintainers privately through an agreed channel.

Include the impact, minimal reproduction steps, affected versions or commits, and any relevant logs or screenshots without secrets. The maintainers will assess the report and coordinate disclosure.

## Scope

Areas of particular interest include exposure of credentials or internal data, abuse of `/api/status`, malicious URLs or responses, D1 state corruption, cache-control bypasses, misleading operational status, and unsafe scripts or HTML.

Documented eventual consistency in Cache API is not itself a vulnerability.

## Deployment practices

- Use your own credentials and isolated D1 databases.
- Apply appropriate WAF and rate-limiting controls.
- Use HTTPS for monitored endpoints.
- Keep secrets out of public variables, source files, and URLs.
- Review configuration and logs regularly.
