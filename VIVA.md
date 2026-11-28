# Viva Q&A cheat sheet (PS010)

## 30-second pitch
"It is a multi-tenant marketplace backend. Vendors are tenants. It is split into auth, vendor, product and order microservices behind an API gateway. The gateway does JWT-protected routing, and load-balances the product service, which runs as two instances, using round-robin with health checks and failover. Each service has its own database."

## Microservices
**Why microservices?** Independent deployment and scaling (product reads are the heaviest, so only that service runs twice), fault isolation, own database per service.
**How do services talk?** REST over HTTP. Internal endpoints (`/internal/...`) are protected with a shared `x-service-key` and are not exposed by the gateway.
**What if the vendor service is down?** Product creation returns 503; browsing products still works (no dependency).
**Order placement consistency?** Stock reservation is an atomic SQL update (`WHERE stock >= qty`); if a later item fails, earlier reservations are released (compensating action, a simple saga). Proven by the "parallel orders never oversell" test (12 parallel orders on 5 items: exactly 5 succeed).
**What is the API gateway for?** Single entry point, routing, rate limiting, load balancing, hides internal ports.

## JWT
**What is in the token?** `sub` (user id), `role`, `tenantId`, `email`, `typ`, `iss`, `aud`, `exp`. Signed HS256.
**Access vs refresh token?** Access: 15 min, sent on every request. Refresh: 7 days, stored hashed (SHA-256) in DB, only used to get a new access token.
**Refresh rotation?** Every refresh invalidates the old refresh token. If an old one is used again we assume theft and revoke all sessions of that user.
**How do you prevent token forgery?** Algorithm pinned to HS256 (rejects `alg: none`), signature verified with the secret, issuer/audience/type checked. Tests cover tampered, forged and `alg:none` tokens.
**Password storage?** bcrypt (salted, cost 10), never returned in responses. Password policy: 8+ chars, letter + digit.
**Brute force?** Rate limit on login/register + account lock for 15 min after 5 failures. Same error for unknown email and wrong password (no user enumeration).
**Authorization?** Role-based (admin/vendor/customer) + ownership checks (tenant).
**Why do services verify the JWT again if the gateway exists?** Defence in depth: a service must never trust the network.
**Logout with stateless JWT?** Access token just expires (short life); refresh token is revoked in the DB.

## Multi-tenancy
**How is tenant isolation done?** Shared database, `tenant_id` column on every tenant-owned row ("discriminator column" model). The tenant id comes only from the verified JWT, so a vendor cannot send someone else's tenant id. Vendors get 403 on other tenants' products; other tenants' orders return 404.
**Alternatives?** Schema per tenant or database per tenant (stronger isolation, higher cost). Mention as future work.

## Load balancing
**Algorithm?** Round-robin (each request goes to the next healthy instance). Visible via `X-Served-By`.
**What if an instance crashes?** Connection error -> instance marked unhealthy -> request retried on the other instance (client sees no error). Health checker pings `/health` every 2s and re-adds it when it recovers.
**Why can 2 instances share one database?** The services are stateless; state is in SQLite (WAL mode + busy timeout handles concurrent writers). In production use PostgreSQL/MySQL.
**Other algorithms?** Least connections, weighted round-robin, IP hash (sticky sessions). Not needed because the service is stateless.
**Why not retry POST on timeout?** The request may already have been processed (duplicate order). We only retry when the connection was refused (nothing processed) or the request is a safe GET.

## Other
**Security measures?** helmet headers, CORS, body size limit, input validation with whitelisting (mass-assignment protection), parameterised SQL (no SQL injection, tested), rate limiting, secrets via environment variables (production mode refuses default secrets).
**Limitations / future work?** SQLite -> PostgreSQL, message queue for orders (async), Docker + nginx/Kubernetes, vendor suspension should also hide products, payment integration, centralised logging.
