# Notification System Design
### Vehicle Maintenance Scheduler — Technical Documentation

---

## Table of Contents

1. [System Architecture](#1-system-architecture)
2. [Algorithmic Approach](#2-algorithmic-approach)
3. [Data Integration](#3-data-integration)
4. [Logging Strategy](#4-logging-strategy)
5. [Notification Flow](#5-notification-flow)
6. [Scalability](#6-scalability)

---

## 1. System Architecture

The backend is built on **Node.js (ESM/CommonJS hybrid)** and is structured around three core responsibilities: data retrieval, schedule optimization, and result dispatch.

### Key Design Decisions

- **Runtime:** Node.js v18+ is required to leverage the native `fetch` API without additional dependencies, keeping the service lightweight and free of third-party HTTP clients.
- **Authentication:** All outbound API calls are authenticated using a Bearer token sourced from `process.env.API_TOKEN`. This environment-based approach ensures credentials are never hardcoded and remain configurable across deployment environments (development, staging, production).
- **Logging Middleware:** A custom logging module (`logging_middleware/index.js`) is imported via CommonJS and used as the sole mechanism for observability. Direct use of `console.log` is strictly prohibited throughout the codebase to enforce structured, remote-first logging.
- **Modularity:** The scheduler, logging middleware, and notification dispatch are maintained as independent modules, enabling isolated testing and clean separation of concerns.

### High-Level Component Map

```
┌─────────────────────────────────────────────┐
│              Scheduler Entry Point           │
│  ┌───────────┐  ┌──────────┐  ┌──────────┐  │
│  │  /depots  │  │/vehicles │  │  Logger  │  │
│  │  Fetcher  │  │ Fetcher  │  │Middleware│  │
│  └─────┬─────┘  └────┬─────┘  └────┬─────┘  │
│        └─────────────┘             │         │
│              ┌──────────────┐      │         │
│              │  DP Knapsack │      │         │
│              │  Algorithm   │      │         │
│              └──────┬───────┘      │         │
│                     │              │         │
│              ┌──────▼───────┐      │         │
│              │  Notification│◄─────┘         │
│              │  Dispatcher  │                │
│              └──────────────┘                │
└─────────────────────────────────────────────┘
```

---

## 2. Algorithmic Approach

The core scheduling problem is modelled as a classical **0/1 Knapsack problem**:

| Domain Concept    | Knapsack Equivalent |
|-------------------|---------------------|
| Depot             | Knapsack instance   |
| `MechanicHours`   | Capacity (W)        |
| Vehicle `Duration`| Item weight (w_i)   |
| Vehicle `Impact`  | Item value (v_i)    |
| Selected vehicles | Optimal item subset |

### Why 2D DP Over 1D DP

While a space-optimised **1D (rolling array)** approach reduces memory consumption to `O(W)`, it **destroys the traceback path** — once the table is overwritten during each item iteration, it is no longer possible to reconstruct which items were selected to achieve the optimal value.

The **2D DP table** (`dp[i][c]`) preserves the full decision history across all items and capacities, enabling an accurate backward traceback to identify the exact subset of `TaskIDs` that form the optimal schedule. Given that the primary output requirement is a named list of selected tasks (not just a total impact score), 2D DP is the correct trade-off.

- **Time Complexity:** `O(n × W)` where `n` = number of vehicles, `W` = depot mechanic hours
- **Space Complexity:** `O(n × W)` — acceptable given typical depot sizes
- **Traceback:** `O(n)` backward pass from `dp[n][W]`

### Core Algorithm

```javascript
function knapsack(capacity, items) {
  const n   = items.length;
  const cap = Math.floor(capacity);

  // 2D DP table — preserves full traceback path
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(cap + 1));

  for (let i = 1; i <= n; i++) {
    const w = Math.floor(items[i - 1].weight);
    const v = items[i - 1].value;

    for (let c = 0; c <= cap; c++) {
      dp[i][c] = dp[i - 1][c]; // exclude item
      if (w <= c) {
        const include = dp[i - 1][c - w] + v;
        if (include > dp[i][c]) dp[i][c] = include; // include item
      }
    }
  }

  // Traceback — identify selected TaskIDs
  const selected = [];
  let c = cap;
  for (let i = n; i > 0; i--) {
    if (dp[i][c] !== dp[i - 1][c]) {
      selected.push(items[i - 1].id);
      c -= Math.floor(items[i - 1].weight);
    }
  }

  return { totalImpact: dp[n][cap], selectedIds: selected.reverse() };
}
```

The algorithm runs independently per depot, meaning each depot's vehicle pool is evaluated in isolation with its own capacity constraint — producing a globally coherent but locally optimal schedule.

---

## 3. Data Integration

Live operational data is retrieved from two REST endpoints at the start of each scheduler run. Both requests are issued **concurrently** using `Promise.all` to minimise total latency.

### Endpoints

| Endpoint                              | Purpose                                              |
|---------------------------------------|------------------------------------------------------|
| `GET /evaluation-service/depots`      | Retrieves all depots with `DepotID` and `MechanicHours` |
| `GET /evaluation-service/vehicles`    | Retrieves all vehicles with `TaskID`, `Duration`, `Impact`, and `depotId` |

### Request Configuration

- **HTTP Client:** Node.js native `fetch` (v18+) — zero external dependencies
- **Authentication:** `Authorization: Bearer ${process.env.API_TOKEN}` header on every request
- **Content Negotiation:** `Content-Type: application/json` declared on all outbound calls
- **Error Handling:** Non-OK HTTP responses (`!response.ok`) throw a structured error that is caught by the top-level handler and forwarded to the logging middleware

### Data Mapping

After retrieval, vehicles are grouped into a `Map` keyed by `depotId`. Each depot then receives only its own subset of vehicles before the knapsack algorithm is invoked, ensuring there is no cross-depot data contamination.

```
depots[]   ──► for each depot
                    │
vehicles[] ──► filter by depot.DepotID
                    │
               knapsack(depot.MechanicHours, matchedVehicles)
                    │
               { totalImpact, selectedIds }
```

---

## 4. Logging Strategy

All observability is handled through a **centralised custom logging middleware** rather than native `console` methods. This enforces a consistent, structured log format and decouples log delivery from the application runtime.

### Middleware Signature

```javascript
async function Log(stack, level, pkg, message)
```

| Parameter | Description                                      | Example          |
|-----------|--------------------------------------------------|------------------|
| `stack`   | Application layer originating the log            | `"backend"`      |
| `level`   | Severity level                                   | `"info"`, `"error"` |
| `pkg`     | Logical package or service name                  | `"service"`      |
| `message` | Human-readable log message                       | `"Scheduler completed successfully"` |

### Remote Log Dispatch

Each call to `Log()` issues an async `POST` request to the remote evaluation server:

- **Endpoint:** `POST http://20.207.122.201/evaluation-service/logs`
- **Auth:** Bearer token from `process.env.API_TOKEN`
- **Body:** JSON-serialised object containing all four parameters
- **Failure Mode:** Silent — network or server errors are swallowed internally so that logging failures never crash the scheduler process

### Logging Lifecycle

```
Scheduler Start  ──► Log("backend", "info",  "service", "Starting scheduler")
         │
    [execution]
         │
    ┌────▼─────┐
    │ Success  ├──► Log("backend", "info",  "service", "Scheduler completed successfully")
    │  Error   ├──► Log("backend", "error", "service", "Scheduler failed: <message>")
    └──────────┘
```

---

## 5. Notification Flow

Once a depot schedule is computed, the system dispatches a structured notification to alert downstream consumers (e.g., depot managers, fleet management dashboards, or mobile applications).

### Proposed Notification Architecture

- **Trigger:** Notification is dispatched immediately after a successful knapsack computation for each depot
- **Transport:** `POST` request to a `/notify` endpoint using native `fetch`
- **Payload:** JSON body containing the depot ID, total computed impact, and the ordered array of selected `TaskIDs`
- **Authentication:** Same Bearer token strategy used for data fetching

### Notification Payload Schema

```json
{
  "depotId": "DEPOT-42",
  "totalImpact": 380,
  "selectedTaskIds": ["TASK-07", "TASK-13", "TASK-21"],
  "generatedAt": "2025-06-10T08:45:00.000Z"
}
```

### Dispatch Flow

```
knapsack() result
      │
      ▼
POST /notify
  Headers: Authorization: Bearer <token>
           Content-Type: application/json
  Body:    { depotId, totalImpact, selectedTaskIds, generatedAt }
      │
      ├── 2xx ──► Log success notification dispatch
      └── !ok  ──► Log warning, continue to next depot (non-blocking)
```

### Design Principles

- **Non-blocking:** A failed notification for one depot must not prevent scheduling or notification of subsequent depots
- **Idempotency:** Each notification payload includes a `generatedAt` ISO timestamp to allow downstream consumers to detect and deduplicate repeated dispatches
- **Extensibility:** The `/notify` endpoint can be backed by a message queue (e.g., AWS SQS, RabbitMQ) to fan out to multiple subscribers without changes to the scheduler itself

---

## 6. Scalability

The Dynamic Programming approach provides strong guarantees around correctness and predictable performance as the operational dataset grows.

### Algorithmic Scalability

- **Vehicle Pool Growth:** Time complexity scales linearly with the number of vehicles (`n`) per depot. Doubling the vehicle count doubles the computation time — a linear and manageable relationship.
- **Capacity Growth:** Time complexity also scales linearly with `MechanicHours` (`W`). In practice, mechanic hour budgets are bounded by real-world shift constraints, keeping `W` within a predictable range.
- **Per-Depot Isolation:** Each depot's knapsack runs independently. This makes the algorithm **embarrassingly parallelisable** — depot computations can be dispatched concurrently using `Promise.all` or offloaded to worker threads (`worker_threads`) with zero algorithmic changes.

### Infrastructure Scalability

- **Stateless Design:** The scheduler holds no persistent in-memory state between runs. It can be deployed as a horizontally-scalable serverless function (e.g., AWS Lambda, Azure Functions) or a containerised microservice behind a load balancer.
- **API Decoupling:** Data is always fetched live from `/depots` and `/vehicles`, meaning the scheduler automatically reflects fleet or staffing changes without redeployment.
- **Logging Throughput:** The remote logging middleware is fire-and-forget with silent failure, ensuring log volume spikes never become a bottleneck or source of cascading failures in the scheduler.

### Growth Projection

| Vehicles per Depot | MechanicHours | DP Table Size | Estimated Runtime |
|--------------------|---------------|---------------|-------------------|
| 50                 | 40            | 2,050 cells   | < 1 ms            |
| 500                | 200           | 100,500 cells | < 10 ms           |
| 5,000              | 500           | 2,500,500 cells | < 200 ms        |
| 50,000             | 1,000         | 50,001,000 cells | ~2–5 s (parallelise) |

For very large fleets, a **branch-and-bound pruning** layer or a **greedy pre-filter** (removing dominated items before DP) can be introduced as a performance optimisation without changing the public interface of the scheduler module.

---

*Generated for internal engineering reference. All endpoint URLs, token handling, and algorithm parameters should be reviewed against current environment configurations before production deployment.*