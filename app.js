/**
 * Hindam Production Tracker — app.js
 * Node.js / Express backend proxying NocoDB v2 REST API
 */

const express = require('express');
const axios   = require('axios');
const path    = require('path');

const app = express();
app.use(express.json());

// ─── Config ───────────────────────────────────────────────────────────────────
const PORT          = process.env.PORT          || 3000;
const NOCODB_URL    = (process.env.NOCODB_URL   || 'https://track.hindam.cloud').replace(/\/$/, '');
const NOCODB_TOKEN  = process.env.NOCODB_TOKEN  || 'nc_pat_bYjMVooNm2nmTIuVJPBac5hUVCnEXxFO1cRuD7mx';
const NOCODB_BASE   = process.env.NOCODB_BASE   || 'prv9tqhu5nuna9j';

// ─── NocoDB Axios Instance ────────────────────────────────────────────────────
const noco = axios.create({
  baseURL : `${NOCODB_URL}/api/v2`,
  headers : { 'xc-token': NOCODB_TOKEN, 'Content-Type': 'application/json' },
  timeout : 10_000,
});

// ─── Metadata Cache ───────────────────────────────────────────────────────────
const meta = {
  stages : { id: null },
  orders : { id: null, stageLinkFieldId: null, stageLinkFieldName: null },
  loaded : false,
};

async function loadMeta() {
  if (meta.loaded) return;

  // 1. Discover table IDs
  const tablesRes = await noco.get(`/meta/bases/${NOCODB_BASE}/tables`);
  const tables    = tablesRes.data.list || [];

  for (const t of tables) {
    if (t.title === 'Stages') meta.stages.id = t.id;
    if (t.title === 'Orders') meta.orders.id = t.id;
  }

  if (!meta.stages.id || !meta.orders.id) {
    const found = tables.map(t => t.title).join(', ');
    throw new Error(`Could not locate Stages/Orders tables. Found: ${found}`);
  }

  // 2. Discover Orders link field that points to Stages
  const fieldsRes = await noco.get(`/meta/tables/${meta.orders.id}/fields`);
  const fields    = fieldsRes.data.list || [];

  const linkField = fields.find(
    f => (f.uidt === 'Links' || f.uidt === 'LinkToAnotherRecord') &&
         (f.colOptions?.related_table_id === meta.stages.id ||
          f.colOptions?.fk_related_model_id === meta.stages.id ||
          f.title === 'Stage' || f.title === 'Stages')
  );

  if (linkField) {
    meta.orders.stageLinkFieldId   = linkField.id;
    meta.orders.stageLinkFieldName = linkField.title;
  } else {
    console.warn('[meta] No link field found between Orders → Stages. Stage updates disabled.');
  }

  meta.loaded = true;
  console.log('[meta] Loaded:', JSON.stringify({ ...meta, loaded: true }));
}

// Ensure meta is loaded before any API call
async function ensureMeta() {
  if (!meta.loaded) await loadMeta();
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * GET /api/health
 * Docker / Dokploy health check
 */
app.get('/api/health', (_req, res) => res.json({ status: 'ok', meta: meta.loaded }));

/**
 * GET /api/stages
 * Returns all stages sorted by the Order field.
 */
app.get('/api/stages', async (_req, res) => {
  try {
    await ensureMeta();
    const r = await noco.get(`/tables/${meta.stages.id}/records`, {
      params: { sort: 'Order', limit: 200 },
    });
    res.json(r.data.list || []);
  } catch (err) {
    console.error('[GET /api/stages]', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch stages', detail: err.response?.data || err.message });
  }
});

/**
 * GET /api/orders/search?q=ORDER_NUMBER
 * Finds an order by Order_Number and resolves its current linked stage.
 */
app.get('/api/orders/search', async (req, res) => {
  try {
    await ensureMeta();
    const q = (req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Query param `q` is required' });

    // 1. Fetch order record
    const orderRes = await noco.get(`/tables/${meta.orders.id}/records`, {
      params: { where: `(Order_Number,eq,${q})`, limit: 1 },
    });
    const list = orderRes.data.list || [];
    if (list.length === 0) return res.status(404).json({ error: 'Order not found' });

    const order = list[0];

    // 2. Resolve linked stage via the links API (more reliable than inline data)
    if (meta.orders.stageLinkFieldId) {
      try {
        const linkRes = await noco.get(
          `/tables/${meta.orders.id}/links/${meta.orders.stageLinkFieldId}/records/${order.Id}`,
          { params: { limit: 1 } }
        );
        order._linkedStage = (linkRes.data.list || [])[0] || null;
      } catch (e) {
        console.warn('[search] Could not fetch linked stage via link API:', e.message);
        // Fallback: try to read inline field value
        const fieldName = meta.orders.stageLinkFieldName;
        if (fieldName && order[fieldName]) {
          const inline = order[fieldName];
          order._linkedStage = Array.isArray(inline) ? inline[0] : inline;
        }
      }
    }

    res.json(order);
  } catch (err) {
    console.error('[GET /api/orders/search]', err.response?.data || err.message);
    res.status(500).json({ error: 'Search failed', detail: err.response?.data || err.message });
  }
});

/**
 * POST /api/orders/:id/advance-stage
 * Body: { recordId, fromStageId?, toStageId }
 * Removes the previous stage link and creates a new one.
 */
app.post('/api/orders/:id/advance-stage', async (req, res) => {
  try {
    await ensureMeta();

    if (!meta.orders.stageLinkFieldId) {
      return res.status(501).json({ error: 'No link field discovered between Orders → Stages.' });
    }

    const { recordId, fromStageId, toStageId } = req.body;
    if (!recordId || !toStageId) {
      return res.status(400).json({ error: '`recordId` and `toStageId` are required' });
    }

    const linkBase = `/tables/${meta.orders.id}/links/${meta.orders.stageLinkFieldId}/records/${recordId}`;

    // 1. Unlink previous stage (if any)
    if (fromStageId) {
      try {
        await noco.delete(linkBase, { data: [{ Id: fromStageId }] });
      } catch (e) {
        console.warn('[advance] Could not unlink old stage:', e.response?.data || e.message);
      }
    }

    // 2. Link to next stage
    await noco.post(linkBase, [{ Id: toStageId }]);

    res.json({ success: true });
  } catch (err) {
    console.error('[POST /api/orders/:id/advance-stage]', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to advance stage', detail: err.response?.data || err.message });
  }
});

// ─── Static Frontend ──────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ─── Startup ──────────────────────────────────────────────────────────────────
(async () => {
  try {
    await loadMeta();
  } catch (err) {
    console.error('[startup] Meta load failed (will retry on first request):', err.message);
    meta.loaded = false;
  }

  app.listen(PORT, () => {
    console.log(`\n🚀  Hindam Tracker  →  http://localhost:${PORT}\n`);
  });
})();
