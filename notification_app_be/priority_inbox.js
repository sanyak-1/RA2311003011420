require('dotenv').config();
const { Log } = require('../logging_middleware/index.js');

const API_URL = 'http://20.207.122.201/evaluation-service/notifications';
const HEADERS  = {
  'Authorization': `Bearer ${process.env.API_TOKEN}`,
  'Content-Type':  'application/json',
};

// ─── Priority Weights ────────────────────────────────────────────────────────

const TYPE_WEIGHT = { Placement: 300, Result: 200, Event: 100 };
const NOW_MS      = Date.now();
const RECENCY_CAP = 7 * 24 * 60 * 60 * 1000; // 7 days in ms

function priorityScore(notification) {
  const typeScore    = TYPE_WEIGHT[notification.type] ?? 0;
  const ageMs        = NOW_MS - new Date(notification.timestamp).getTime();
  const recencyScore = Math.max(0, 100 * (1 - ageMs / RECENCY_CAP));
  return typeScore + recencyScore;
}

// ─── Min-Heap (keyed on score) ────────────────────────────────────────────────

class MinHeap {
  constructor(capacity) {
    this.capacity = capacity;
    this.heap     = [];
  }

  get size() { return this.heap.length; }

  #parent(i) { return (i - 1) >> 1; }
  #left(i)   { return (i << 1) + 1; }
  #right(i)  { return (i << 1) + 2; }

  #swap(a, b) {
    const tmp      = this.heap[a];
    this.heap[a]   = this.heap[b];
    this.heap[b]   = tmp;
  }

  #bubbleUp(i) {
    while (i > 0) {
      const p = this.#parent(i);
      if (this.heap[p].score <= this.heap[i].score) break;
      this.#swap(p, i);
      i = p;
    }
  }

  #siftDown(i) {
    const n = this.size;
    while (true) {
      let smallest = i;
      const l = this.#left(i);
      const r = this.#right(i);
      if (l < n && this.heap[l].score < this.heap[smallest].score) smallest = l;
      if (r < n && this.heap[r].score < this.heap[smallest].score) smallest = r;
      if (smallest === i) break;
      this.#swap(smallest, i);
      i = smallest;
    }
  }

  push(item) {
    if (this.size < this.capacity) {
      this.heap.push(item);
      this.#bubbleUp(this.size - 1);
    } else if (item.score > this.heap[0].score) {
      this.heap[0] = item;
      this.#siftDown(0);
    }
  }

  extractSorted() {
    const result = [];
    const copy   = new MinHeap(this.capacity);
    copy.heap    = [...this.heap];
    while (copy.size > 0) {
      result.push(copy.heap[0]);
      copy.heap[0] = copy.heap[copy.size - 1];
      copy.heap.pop();
      copy.#siftDown(0);
    }
    return result.reverse();
  }
}

// ─── Renderer ─────────────────────────────────────────────────────────────────

function renderInbox(notifications) {
  const divider = '─'.repeat(72);
  const badge   = { Placement: '🏆', Result: '📊', Event: '📅' };

  let out = `\n┌${divider}┐\n`;
  out    += `│${'  🔔  PRIORITY INBOX — TOP 10 NOTIFICATIONS'.padEnd(72)}│\n`;
  out    += `├${divider}┤\n`;

  notifications.forEach((n, idx) => {
    const rank    = `#${idx + 1}`.padEnd(3);
    const icon    = badge[n.type] ?? '🔔';
    const type    = (n.type ?? 'Unknown').padEnd(10);
    const score   = `Score: ${n.score.toFixed(1)}`.padEnd(16);
    const ts      = new Date(n.timestamp).toLocaleString('en-GB', { hour12: false });
    const title   = (n.message ?? 'Untitled').slice(0, 36).padEnd(36);

    out += `│  ${rank} ${icon} ${type}  ${title}  ${score}  ${ts}  │\n`;
    if (idx < notifications.length - 1) out += `│${' '.repeat(72)}│\n`;
  });

  out += `└${divider}┘\n`;
  process.stdout.write(out);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

(async () => {
  await Log('backend', 'info', 'service', 'Starting priority inbox scheduler');

  try {
    const res = await fetch(API_URL, { headers: HEADERS });

    if (!res.ok) {
      throw new Error(`Failed to fetch notifications — HTTP ${res.status}`);
    }

    const data = await res.json();
    const list = data.notifications || [];

    const heap = new MinHeap(10);

    for (const raw of list) {
      const n = {
        id: raw.ID,
        type: raw.Type,
        message: raw.Message,
        timestamp: raw.Timestamp
      };
      heap.push({ ...n, score: priorityScore(n) });
    }

    const top10 = heap.extractSorted();
    renderInbox(top10);

    await Log('backend', 'info', 'service', `Priority inbox built — ${top10.length} items ranked`);

  } catch (err) {
    await Log('backend', 'error', 'service', `Priority inbox failed: ${err.message}`);
  }
})();