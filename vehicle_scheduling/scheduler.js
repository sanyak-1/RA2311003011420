require('dotenv').config();
const { Log } = require('../logging_middleware/index.js');

const API_BASE = 'http://20.207.122.201/evaluation-service';
const headers = {
  'Authorization': `Bearer ${process.env.API_TOKEN}`,
  'Content-Type': 'application/json',
};

// Bulletproof 2D DP Knapsack Algorithm
function knapsack(capacity, items) {
  const n = items.length;
  const cap = Math.floor(capacity);
  
  // Create a 2D array: dp[items][capacity]
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(cap + 1));

  // Fill the 2D DP table
  for (let i = 1; i <= n; i++) {
    const w = Math.floor(items[i - 1].weight);
    const v = items[i - 1].value;
    for (let c = 0; c <= cap; c++) {
      if (w <= c) {
        dp[i][c] = Math.max(dp[i - 1][c], dp[i - 1][c - w] + v);
      } else {
        dp[i][c] = dp[i - 1][c];
      }
    }
  }

  // 100% accurate Traceback using the 2D table
  const selectedIds = [];
  let c = cap;
  for (let i = n; i > 0; i--) {
    if (dp[i][c] !== dp[i - 1][c]) {
      selectedIds.push(items[i - 1].id);
      c -= Math.floor(items[i - 1].weight);
    }
  }

  return { totalImpact: dp[n][cap], selectedIds: selectedIds.reverse() };
}

function renderSchedule(results) {
  const line = '─'.repeat(60);
  let out = `\n╔${line}╗\n`;
  out += `║  🚗  VEHICLE MAINTENANCE SCHEDULE RESULTS${' '.repeat(17)}║\n`;
  out += `╠${line}╣\n`;

  for (const r of results) {
    out += `║  Depot ID     : ${String(r.depotId).padEnd(42)}║\n`;
    out += `║  Total Impact : ${String(r.totalImpact).padEnd(42)}║\n`;
    out += `║  Task IDs     : ${String(r.selectedIds.join(', ') || 'None').padEnd(42)}║\n`;
    out += `╠${line}╣\n`;
  }

  out = out.slice(0, -(line.length + 3));
  out += `╚${line}╝\n`;
  process.stdout.write(out);
}

(async () => {
  await Log('backend', 'info', 'service', 'Starting scheduler');

  try {
    const [depotsRes, vehiclesRes] = await Promise.all([
      fetch(`${API_BASE}/depots`, { headers }),
      fetch(`${API_BASE}/vehicles`, { headers }),
    ]);

    if (!depotsRes.ok || !vehiclesRes.ok) {
      throw new Error(`HTTP error — depots: ${depotsRes.status}, vehicles: ${vehiclesRes.status}`);
    }

    const depotsRaw   = await depotsRes.json();
    const vehiclesRaw = await vehiclesRes.json();

    const depotsList = depotsRaw.depots || [];
    const vehiclesList = vehiclesRaw.vehicles || [];

    const allItems = vehiclesList.map(v => ({
      id:     v.TaskID,
      weight: v.Duration,
      value:  v.Impact,
    }));

    const results = [];

    for (const depot of depotsList) {
      const depotId  = depot.ID;
      const capacity = depot.MechanicHours;

      const { totalImpact, selectedIds } = knapsack(capacity, allItems);
      results.push({ depotId, totalImpact, selectedIds });
    }

    renderSchedule(results);
    await Log('backend', 'info', 'service', 'Scheduler completed successfully');

  } catch (err) {
    console.log("🚨 HIDDEN ERROR:", err);
    await Log('backend', 'error', 'service', `Scheduler failed: ${err.message}`);
  }
})();