# Security Policy

## Supported versions

Only the main branch and latest release are actively maintained.

## Reporting a vulnerability

Please do not report vulnerabilities in public issues. Use GitHub's private vulnerability reporting if available, or contact the maintainers privately through an agreed channel.

Include the impact, minimal reproduction steps, affected versions or commits, and any relevant logs or screenshots without secrets. The maintainers will assess the report and coordinate disclosure.

## Scope

Areas of particular interest include exposure of credentials or internal data, abuse of `/api/status?check=1`, malicious URLs or responses, KV corruption, cache-control bypasses, misleading operational status, and unsafe scripts or HTML.

Documented eventual consistency in Workers KV and Cache API is not itself a vulnerability.

## Deployment practices

- Use your own credentials and isolated KV namespaces.
- Apply appropriate WAF and rate-limiting controls.
- Use HTTPS for monitored endpoints.
- Keep secrets out of public variables, source files, and URLs.
- Review configuration and logs regularly.
