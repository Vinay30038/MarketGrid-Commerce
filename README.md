# PS010: Multi-Tenant E-Commerce Marketplace & Vendor Management System

Microservices backend (Node.js + Express + SQLite) with JWT authentication, tenant-isolated CRUD and a round-robin load balancer.

## Run in VS Code (3 steps)

Requirements: **Node.js 22.13 or newer** (LTS from nodejs.org; `node -v` to check). Nothing else: the database is Node's built-in SQLite, so nothing is compiled.

1. `File > Open Folder...` and select this folder
2. Open the terminal (`` Ctrl+` ``) and run:
   ```bash
   npm install
   npm start
   ```
3. Open a **second** terminal and run `npm run demo` (prints a full walkthrough), or open `requests.http` and click **Send Request** (install the *REST Client* extension, VS Code will suggest it).

Other commands: `npm test` runs 19 automated end-to-end tests. Press `F5` to run/debug from the "Run & Debug" panel.

Admin login (seeded automatically): `admin@marketplace.com` / `Admin@12345`

> If you see "needs Node.js 22.13 or newer", install the latest LTS from nodejs.org, restart VS Code and retry.

## Admin portal

Open **http://localhost:3000/admin** and sign in as `admin@marketplace.com` / `Admin@12345`. Dashboard counts, approve/suspend vendors, delete products, update/delete orders, list users. It uses the same JWT-protected `/api` routes (code: `src/gateway/public/`).

## Service registry (Eureka-style)

Open **http://localhost:8761** after `npm start`. Every service registers itself on start and sends a heartbeat every 5s; the dashboard shows each application, its instances and UP/DOWN status (product-service shows 2 instances). JSON: `/eureka/apps`. Code: `src/registry/index.js`, `src/shared/registry-client.js`.

## Architecture

```
                         Client (VS Code REST Client / Postman / curl)
                                         |
                                  API Gateway :3000
                       (rate limit, routing, ROUND-ROBIN LOAD BALANCER,
                        health checks, automatic failover)
          ______________|_____________________|___________________|____________
         |                    |                           |                     |
   auth-service :3001   vendor-service :3002   product-service x2        order-service :3005
   users, JWT,          store profiles,        instance 1 :3003          orders, line items,
   refresh tokens       approval workflow      instance 2 :3004          stock reservation
   (auth.db)            (vendor.db)            (shared product.db)       (order.db)
```

- **Database per service** (separate SQLite file each), services talk over HTTP.
- **Multi-tenancy**: every vendor is a tenant (`tenantId` generated at registration, stored in the JWT). A vendor can only create/update/delete products of their own tenant. The tenant is **always taken from the token, never from the request body**.
- **Inter-service calls**: product-service asks vendor-service "is this vendor approved?"; order-service asks product-service to reserve stock (atomic `UPDATE ... WHERE stock >= qty`, so overselling is impossible even with 2 instances). These internal endpoints need a secret `x-service-key` and are not reachable through the gateway.

## Rubric mapping

| Rubric | Where it is implemented |
|---|---|
| **1. Microservice implementation** | 5 independent services + gateway: `src/auth-service`, `src/vendor-service`, `src/product-service`, `src/order-service`, `src/gateway`. Own DB each, REST APIs, inter-service communication, health endpoints, start with one command (`scripts/start-all.js`). |
| **2. JWT authentication** | `src/shared/jwt.js`, `src/auth-service`. Access token (15 min) + refresh token (7 days) with **rotation and reuse detection**, logout/revocation, bcrypt password hashing, algorithm pinned to HS256 (blocks `alg:none`), issuer/audience/token-type checks, role-based access control (admin / vendor / customer), login rate limiting + account lockout, generic login errors, every service re-verifies the token, helmet security headers, input validation. |
| **3. CRUD with load balancing** | Full CRUD on products, vendors and orders. Product-service runs as **2 instances** behind the gateway's round-robin load balancer (`src/shared/lb.js`, `src/gateway/index.js`) with health checks and failover. Every response carries `X-Served-By` so the balancing is visible. Pagination, search, filter and sort on listings. |

## API summary (all via `http://localhost:3000`)

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/auth/register` | public | register as `customer` or `vendor` |
| POST | `/api/auth/login` | public | get access + refresh token |
| POST | `/api/auth/refresh` | public | rotate refresh token |
| POST | `/api/auth/logout` | public | revoke refresh token |
| GET | `/api/auth/me` | any user | current user |
| GET | `/api/auth/users` | admin | list users |
| POST | `/api/vendors` | vendor | create own store profile (starts `pending`) |
| GET | `/api/vendors`, `/api/vendors/:tenantId` | public / admin | list / read stores |
| PUT | `/api/vendors/:tenantId` | owner, admin | update store |
| PATCH | `/api/vendors/:tenantId/status` | admin | approve / suspend |
| DELETE | `/api/vendors/:tenantId` | admin | delete store |
| POST | `/api/products` | approved vendor | create product |
| GET | `/api/products` | public | list (`?q=&category=&tenantId=&minPrice=&maxPrice=&inStock=&sort=&order=&page=&limit=`) |
| GET | `/api/products/:id` | public | read product |
| PUT | `/api/products/:id` | owner vendor, admin | update product |
| DELETE | `/api/products/:id` | owner vendor, admin | delete product |
| POST | `/api/orders` | customer | place order (reserves stock) |
| GET | `/api/orders`, `/api/orders/:id` | customer / vendor / admin | own orders / orders containing own products / all |
| PATCH | `/api/orders/:id/status` | customer (cancel pending), vendor, admin | status workflow, cancel restocks |
| DELETE | `/api/orders/:id` | admin | delete cancelled/delivered order |
| GET | `/gateway/status` | public | load balancer health + counters |

## Load balancing demo (for the viva)

1. `npm start`, then `npm run demo`: step 5 shows 10 requests alternating between `product-service:3003` and `product-service:3004`.
2. Failover: find the terminal output of `product-service:3004`, or simply stop it (in a 3rd terminal: `node src/product-service/index.js` with `PORT=3004` is the same process). With one instance down, every request is still answered by the other one, and `/gateway/status` shows `healthy: false` for the dead instance. When it comes back it is picked up again within ~2 seconds. (This exact scenario is covered by the automated test `load balancing: failover...`.)

## Configuration (optional environment variables)

`BASE_PORT` (default 3000), `JWT_SECRET`, `INTERNAL_SERVICE_KEY`, `ACCESS_TTL` (default `15m`), `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `DATA_DIR`, `NODE_ENV=production` (refuses to start with the default secrets).

## Project structure

```
src/shared/       config, db, jwt, http helpers, validation, load balancer
src/gateway/      API gateway + reverse proxy + load balancer
src/auth-service/ src/vendor-service/ src/product-service/ src/order-service/
scripts/          start-all.js (launcher), demo.js (live demo), stack.js
tests/e2e.test.js 19 end-to-end tests
requests.http     click-to-run API calls for VS Code
docs/VIVA.md      viva questions and answers
```
