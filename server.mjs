import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';

const ROOT_DIR = path.dirname(new URL(import.meta.url).pathname);
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
const DATA_DIR = path.join(ROOT_DIR, '.wrangler');
const FILES_DIR = path.join(DATA_DIR, 'local-files');
const DB_PATH = path.join(DATA_DIR, 'local.sqlite');

// 1. Shim `cloudflare:workers` before importing worker/index.js
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'cloudflare:workers' };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers') {
      return {
        shortCircuit: true,
        format: 'module',
        source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    return nextLoad(url, context);
  },
});

// 2. Patch WebSocketPair / WebSocketRequestResponsePair / Response(101)
const NativeResponse = globalThis.Response;
class WorkerResponse extends NativeResponse {
  constructor(body, init) {
    if (init && init.status === 101) {
      return {
        status: 101,
        ok: false,
        statusText: 'Switching Protocols',
        headers: new Headers(init.headers || {}),
        webSocket: init.webSocket || null,
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => '',
        json: async () => ({}),
      };
    }
    super(body, init);
  }
}
globalThis.Response = WorkerResponse;

class ShimWebSocket {
  constructor() {
    this._attachment = null;
    this._peer = null;
    this._realWs = null;
    this._closed = false;
    this._closeReason = null;
  }
  accept() {}
  serializeAttachment(value) {
    this._attachment = value === undefined ? null : JSON.parse(JSON.stringify(value));
  }
  deserializeAttachment() {
    return this._attachment;
  }
  send(data) {
    if (this._closed) return;
    if (this._realWs && this._realWs.readyState === 1) {
      this._realWs.send(data);
    }
  }
  close(code = 1000, reason = '') {
    if (this._closed) return;
    this._closed = true;
    this._closeReason = { code, reason };
    if (this._realWs && (this._realWs.readyState === 0 || this._realWs.readyState === 1)) {
      try {
        this._realWs.close(code, reason);
      } catch {
        try { this._realWs.terminate(); } catch {}
      }
    }
  }
}

globalThis.WebSocketPair = class WebSocketPair {
  constructor() {
    const client = new ShimWebSocket();
    const server = new ShimWebSocket();
    client._peer = server;
    server._peer = client;
    this[0] = client;
    this[1] = server;
  }
  [Symbol.iterator]() {
    return [this[0], this[1]].values();
  }
};

globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
};

// 3. Load env from wrangler.json vars + .dev.vars + process.env
function loadEnv() {
  const envVars = {};
  try {
    const wranglerCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'wrangler.json'), 'utf8'));
    if (wranglerCfg?.vars && typeof wranglerCfg.vars === 'object') {
      Object.assign(envVars, wranglerCfg.vars);
    }
  } catch {}
  try {
    const devVars = fs.readFileSync(path.join(ROOT_DIR, '.dev.vars'), 'utf8');
    for (const rawLine of devVars.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      envVars[key] = val;
    }
  } catch {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) envVars[k] = v;
  }
  if (!envVars.SETUP_SECRET) envVars.SETUP_SECRET = 'local-dev-setup-secret';
  if (!envVars.TOPIC_PASSWORD_KEY) envVars.TOPIC_PASSWORD_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
  if (!envVars.LOCAL_AUTH_CHALLENGE) envVars.LOCAL_AUTH_CHALLENGE = 'true';
  if (!envVars.LOCAL_AUCTION_EMBED && !(envVars.GOOGLE_CLIENT_ID && envVars.GOOGLE_CLIENT_SECRET)) {
    envVars.LOCAL_AUCTION_EMBED = 'true';
  }
  return envVars;
}

// 4. D1 SQLite adapter using node:sqlite
function normalizeSqlParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Uint8Array ? Array.from(v) : v;
  }
  return out;
}

function createD1Database(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const hasUsers = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (!hasUsers) {
    const schema = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'production-schema.sql'), 'utf8');
    sqlite.exec(schema);
  }
  const ts = Date.now();
  const designUsers = [
    ['u_design_admin', 'admin', 'Admin Procurement', 'admin'],
    ['u_design_procurement', 'procurement', 'Tim Procurement', 'procurement'],
    ['u_design_vendor', 'vendor', 'PT Mitra Vendor', 'vendor'],
  ];
  for (const [id, username, name, role] of designUsers) {
    const exists = sqlite.prepare('SELECT id FROM users WHERE id = ?').get(id);
    if (!exists) {
      sqlite.prepare(
        "INSERT OR IGNORE INTO users (id, username, name, password_hash, password_salt, role, status, created_at) VALUES (?, ?, ?, 'no-login-required', 'no-login-required', ?, 'active', ?)"
      ).run(id, username, name, role, ts);
    }
    const tokenHash = crypto.createHash('sha256').update(`design-mode-session:${role}`).digest('hex');
    sqlite.prepare(
      'INSERT OR IGNORE INTO sessions (token_hash, user_id, created_at, expires_at, last_activity) VALUES (?, ?, ?, ?, ?)'
    ).run(tokenHash, id, ts, 253402300799000, ts);
  }

  seedStarterData(sqlite, ts);

  function makeStatement(sql, bound = []) {
    return {
      _sql: sql,
      _params: bound,
      bind(...args) {
        return makeStatement(sql, args.map(normalizeSqlParam));
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        if (!row) return null;
        if (colName !== undefined) return row[colName] ?? null;
        return normalizeRow(row);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...bound).map(normalizeRow);
        return { results, success: true, meta: { duration: 0, changes: 0, last_row_id: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
      _execSync() {
        const stmt = sqlite.prepare(sql);
        if (stmt.columns().length > 0) {
          const results = stmt.all(...bound).map(normalizeRow);
          const isDml = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
          const changes = isDml ? Number(sqlite.prepare('SELECT changes() AS c').get()?.c || 0) : 0;
          return { results, success: true, meta: { duration: 0, changes, last_row_id: 0 } };
        }
        const info = stmt.run(...bound);
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((st) => st._execSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}

function seedStarterData(sqlite, ts) {
  const countOf = (table, where = '1=1') =>
    Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get()?.n || 0);

  if (countOf('categories') === 0) {
    const categories = [
      ['cat_it', 'IT & Hardware', 1, 1],
      ['cat_logistik', 'Logistik & Gudang', 1, 2],
      ['cat_kemasan', 'Kemasan & ATK', 1, 3],
      ['cat_ops', 'Operasional', 1, 4],
    ];
    const stmt = sqlite.prepare(
      'INSERT OR IGNORE INTO categories (id, name, is_active, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const [id, name, isActive, sortOrder] of categories) {
      stmt.run(id, name, isActive, sortOrder, ts, ts);
    }
  }

  if (countOf('projects') === 0) {
    const insertProject = sqlite.prepare(
      'INSERT OR IGNORE INTO projects (id, name, description, category, period, status, created_by, created_at, is_hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
    );
    insertProject.run(
      'prj_seed_1',
      'Pengadaan Perangkat Gudang & Cabang Q4',
      'Diskusi spesifikasi teknis perangkat operasional, hand pallet, dan perangkat IT untuk hub sortation.',
      'IT & Hardware',
      'Q4 2026',
      'open',
      'u_design_procurement',
      ts - 3 * 86400000
    );
    insertProject.run(
      'prj_seed_2',
      'Standarisasi Kemasan & Karung Sortasi',
      'Penyesuaian standar karung, lakban, dan perlengkapan kemasan cabang operasional.',
      'Kemasan & ATK',
      'Q4 2026',
      'open',
      'u_design_admin',
      ts - 2 * 86400000
    );

    const insertTopic = sqlite.prepare(
      'INSERT OR IGNORE INTO topics (id, project_id, title, description, status, created_by, created_at, sort_order, is_hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
    );
    insertTopic.run(
      'top_seed_1',
      'prj_seed_1',
      'Spesifikasi Teknis Perangkat Gudang & IT',
      'Konfirmasi garansi resmi, SLA penggantian unit, dan jadwal pengiriman ke hub utama.',
      'open',
      'u_design_procurement',
      ts - 2 * 86400000,
      1
    );
    insertTopic.run(
      'top_seed_2',
      'prj_seed_2',
      'Klarifikasi Ukuran Karung Sortasi 90x120',
      'Pembahasan ketebalan bahan dan estimasi lead time pengiriman ke hub utama.',
      'open',
      'u_design_admin',
      ts - 86400000,
      1
    );

    const insertMsg = sqlite.prepare(
      "INSERT OR IGNORE INTO messages (id, project_id, topic_id, sender_id, body, visibility, created_at, unread_eligible) VALUES (?, ?, ?, ?, ?, 'visible', ?, 1)"
    );
    insertMsg.run(
      'msg_seed_1',
      'prj_seed_1',
      'top_seed_1',
      'u_design_procurement',
      'Selamat datang di forum diskusi pengadaan perangkat gudang & IT. Silakan ajukan pertanyaan terkait spesifikasi atau jadwal pengiriman.',
      ts - 86400000
    );
    insertMsg.run(
      'msg_seed_2',
      'prj_seed_1',
      'top_seed_1',
      'u_design_vendor',
      'Terima kasih Tim Procurement. Apakah garansi unit minimal 3 tahun on-site sudah termasuk dalam dokumen penawaran?',
      ts - 43200000
    );
    insertMsg.run(
      'msg_seed_3',
      'prj_seed_2',
      'top_seed_2',
      'u_design_admin',
      'Mohon pastikan spesifikasi ukuran karung 90x120 cm sesuai standar gudang sebelum mengajukan penawaran.',
      ts - 36000000
    );
  }

  const insertCatalog = sqlite.prepare(
    'INSERT OR IGNORE INTO portal_catalog (kind, id, record) VALUES (?, ?, ?)'
  );
  if (countOf('portal_catalog', "kind = 'barang'") === 0) {
    const items = [
      { id: 'itm-157', itemCode: 'B00000157', itemName: 'Sanity Disposal', specification: 'Sanity Disposal', status: 'Active', uom: 'BOX', materialGroup: 'Disposal', price: 0 },
      { id: 'itm-156', itemCode: 'B00000156', itemName: 'KARUNG (90, HIJAU)', specification: 'ukuran 90 x 120', status: 'Active', uom: 'PC', materialGroup: 'Consumable', price: 0 },
      { id: 'itm-155', itemCode: 'B00000155', itemName: 'KURSI BASO', specification: 'Kursi Bakso Bulat (Alas Busa) susun besi 50 cm', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
      { id: 'itm-154', itemCode: 'B00000154', itemName: 'KIPAS ANGIN SEKAI IWF 3077', specification: 'Kipas Angin SEKAI IWF 3077 Ukuran 75 cm (30")', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
      { id: 'itm-153', itemCode: 'B00000153', itemName: 'HARD DISK 2 TB SEAGATE SURVEILLANCE', specification: 'HDD Seagate 2 TB Surveillance SkyHawk Series', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
      { id: 'itm-150', itemCode: 'B00000150', itemName: 'HAND PALLET', specification: 'Hand Lift CBY-BF 3.0 Capacity 2000kg Fork Width 865mm Fork Length 1220mm', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
      { id: 'itm-149', itemCode: 'B00000149', itemName: 'DVR 16', specification: 'DVR HIKVISION 16CH iDS-7216HQHI-M2/S TURBO HD SUPPORT FACE DETECTION', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
      { id: 'itm-148', itemCode: 'B00000148', itemName: 'DVR 32', specification: 'iDS-7232HQHI-M2/S Hikvision DVR NVR Kamera CCTV 5MP 32CH+8CH IP Camera', status: 'Active', uom: 'PC', materialGroup: 'Asset', price: 0 },
    ];
    for (const item of items) insertCatalog.run('barang', item.id, JSON.stringify(item));
  }

  if (countOf('portal_catalog', "kind = 'alamat'") === 0) {
    const addresses = [
      { id: 'addr-02', addressCode: 'A00000002', addressName: 'Kantor Pusat Menara 2 BTN', deliveryLocationDetail: 'Menara 2 BTN Lantai 12, Jl. HR Rasuna Said Kav. C-10, Jakarta Selatan 12980', province: 'DKI JAKARTA', city: 'Administrasi Jakarta Selatan', status: 'Active' },
      { id: 'addr-06', addressCode: 'A00000006', addressName: 'Hub Sortation Sunter Jakarta Utara', deliveryLocationDetail: 'Jl. Agung Timur IX Blok O1 No. 22, Sunter Jaya, Tanjung Priok, Jakarta Utara 14350', province: 'DKI JAKARTA', city: 'Administrasi Jakarta Utara', status: 'Active' },
      { id: 'addr-11', addressCode: 'A00000011', addressName: 'SiCepat Ekspres Hub Surabaya', deliveryLocationDetail: 'Kawasan Industri Rungkut SIER Jl. Berbek Industri I No. 14, Sidoarjo, Jawa Timur 61256', province: 'JAWA TIMUR', city: 'Surabaya', status: 'Active' },
      { id: 'addr-12', addressCode: 'A00000012', addressName: 'SiCepat Ekspres Hub Semarang', deliveryLocationDetail: 'Kawasan Industri Candi Blok 11 No. 8, Ngaliyan, Kota Semarang, Jawa Tengah 50181', province: 'JAWA TENGAH', city: 'Semarang', status: 'Active' },
      { id: 'addr-03', addressCode: 'A00000003', addressName: 'SiCepat Ekspres Makassar', deliveryLocationDetail: 'Pergudangan Parangloe Indah Blok K3 No 10, Kelurahan Bira, Kecamatan Tamanlarea, Kota Makassar, Sulawesi Selatan 90241', province: 'SULAWESI SELATAN', city: 'Makassar', status: 'Active' },
    ];
    for (const addr of addresses) insertCatalog.run('alamat', addr.id, JSON.stringify(addr));
  }

  if (countOf('portal_catalog', "kind = 'vendor'") === 0) {
    const vendors = [
      {
        id: 'dir-mitra-vendor',
        linkedVendorId: 'u_design_vendor',
        vendorCode: 'V-0001',
        companyName: 'PT Mitra Vendor',
        entities: ['SiCepat Ekspres', 'SiCepat Logistik'],
        picName: 'Budi Santoso',
        city: 'Administrasi Jakarta Selatan',
        province: 'DKI JAKARTA',
        email: 'sales@mitravendor.co.id',
        phone: '+62 21-5550-1200',
        adminStatus: 'Approve by procurement',
        vendorStatus: 'Active',
        categories: ['Alat Elektronik & IT Hardware', 'Kemasan & Material Packaging'],
        contactName: 'Budi Santoso',
      },
      {
        id: 'dir-1',
        vendorCode: 'V-0002',
        companyName: 'SOFTWAREONE INDONESIA',
        entities: ['SiCepat Ekspres', 'SiCepat Logistik'],
        picName: 'Yeandly Putri',
        city: 'Administrasi Jakarta Selatan',
        province: 'DKI JAKARTA',
        email: 'Sales.id1@softwareone.com',
        phone: '+62 21-5082-1900',
        adminStatus: 'Waiting for approval',
        vendorStatus: 'On Process',
        categories: ['Alat Elektronik & IT Hardware'],
        contactName: 'Yeandly Putri',
      },
      {
        id: 'dir-2',
        vendorCode: 'V-0003',
        companyName: 'PT NEXA MUDA LOGISPEED',
        entities: ['SiCepat Ekspres', 'SiCepat Logistik'],
        picName: 'Ridzky',
        city: 'Administrasi Jakarta Timur',
        province: 'DKI JAKARTA',
        email: 'nmlnexa@gmail.com',
        phone: '+62 812-8840-1120',
        adminStatus: 'Approve by procurement',
        vendorStatus: 'Active',
        categories: ['Transportasi & Ekspedisi Pihak Ketiga'],
        contactName: 'Ridzky',
      },
    ];
    for (const vendor of vendors) insertCatalog.run('vendor', vendor.id, JSON.stringify(vendor));
  }

  if (countOf('auctions') === 0) {
    const specData = {
      items: [
        { code: 'B00000150', name: 'HAND PALLET', qty: 10, uom: 'PC', spec: 'Hand Lift CBY-BF 3.0 Capacity 2000kg Fork Width 865mm Fork Length 1220mm' },
        { code: 'B00000156', name: 'KARUNG (90, HIJAU)', qty: 500, uom: 'PC', spec: 'ukuran 90 x 120' },
      ],
      addr: {
        code: 'A00000006',
        name: 'Hub Sortation Sunter Jakarta Utara',
        detail: 'Jl. Agung Timur IX Blok O1 No. 22, Sunter Jaya, Tanjung Priok, Jakarta Utara 14350',
      },
      notes: 'Pengiriman bertahap maksimal 14 hari kerja setelah PO terbit.',
    };
    const specText =
      'HAND PALLET (10 PC) & KARUNG (90, HIJAU) (500 PC)\n' +
      'Lokasi: Hub Sortation Sunter Jakarta Utara\n' +
      'Catatan tambahan: Pengiriman bertahap maksimal 14 hari kerja setelah PO terbit.' +
      '\n%%RA-DATA%%' + JSON.stringify(specData);

    sqlite.prepare(
      'INSERT OR IGNORE INTO auction_rfqs (id, reference, title, specification, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('rfq_seed_1', 'RFQ-2026-001', 'Pengadaan Hand Pallet & Karung Sortation Q4', specText, 'u_design_procurement', ts - 7200000);

    sqlite.prepare(
      "INSERT OR IGNORE INTO auctions (id, rfq_id, status, currency, deadline, created_by, created_at, rfq_version, close_method, extension_window, extension_seconds, extension_limit, extensions_used) VALUES (?, ?, 'live', 'IDR', ?, ?, ?, 1, 'hard', 120, 120, 3, 0)"
    ).run('auc_seed_1', 'rfq_seed_1', ts + 7 * 86400000, 'u_design_procurement', ts - 7200000);

    sqlite.prepare(
      'INSERT OR IGNORE INTO auction_assignments (auction_id, vendor_id, acknowledged_at) VALUES (?, ?, NULL)'
    ).run('auc_seed_1', 'u_design_vendor');
  }

  if (countOf('support_conversations') === 0) {
    sqlite.prepare(
      "INSERT OR IGNORE INTO support_conversations (id, vendor_id, assigned_to, status, created_at, updated_at, last_message_at, closed_at, greeting_text) VALUES (?, ?, NULL, 'closed', ?, ?, ?, ?, ?)"
    ).run(
      'sc_seed_1',
      'u_design_vendor',
      ts - 3600000,
      ts - 1800000,
      ts - 1800000,
      ts - 1800000,
      'Selamat datang di Live Chat Procurement SiCepat Ekspres. Silakan sampaikan kebutuhan atau pertanyaan Anda.'
    );
    sqlite.prepare(
      "INSERT OR IGNORE INTO support_messages (id, conversation_id, sender_id, sender_role, body, created_at, sender_name_snapshot) VALUES (?, ?, ?, 'vendor', ?, ?, ?)"
    ).run(
      'sm_seed_1',
      'sc_seed_1',
      'u_design_vendor',
      'Halo Tim Procurement, kami ingin mengonfirmasi jadwal pengiriman dan kelengkapan dokumen penawaran untuk RFQ-2026-001.',
      ts - 1800000,
      'PT Mitra Vendor'
    );
  }

  if (countOf('portal_timeline_updates') === 0) {
    const updates = [
      {
        year: '2026',
        date: '2026-11-26',
        status: 'open',
        title: 'Pembukaan RFQ Perangkat Gudang & Kemasan Q4',
        description: 'Seluruh vendor aktif dapat meninjau spesifikasi pada menu Topik dan mengajukan penawaran melalui Submit Penawaran.',
        topicId: 'top_seed_1',
      },
    ];
    sqlite.prepare(
      'INSERT OR IGNORE INTO portal_timeline_updates (id, content_json, updated_at) VALUES (1, ?, ?)'
    ).run(JSON.stringify(updates), ts);
  }
}

// 5. Local R2 file store adapter
function createLocalFilesStore(baseDir) {
  fs.mkdirSync(baseDir, { recursive: true });
  const resolveKey = (key) => path.join(baseDir, crypto.createHash('sha256').update(String(key)).digest('hex'));
  return {
    async get(key) {
      const filePath = resolveKey(key);
      const metaPath = filePath + '.json';
      if (!fs.existsSync(filePath)) return null;
      const buf = await fs.promises.readFile(filePath);
      let meta = {};
      try { meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')); } catch {}
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(buf);
            controller.close();
          },
        }),
        size: buf.byteLength,
        httpMetadata: meta.httpMetadata || {},
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    },
    async put(key, value, options = {}) {
      const filePath = resolveKey(key);
      const metaPath = filePath + '.json';
      let buf;
      if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
        buf = value;
      } else if (value instanceof ArrayBuffer) {
        buf = new Uint8Array(value);
      } else if (value && typeof value.getReader === 'function') {
        const chunks = [];
        const reader = value.getReader();
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(chunk));
        }
        buf = Buffer.concat(chunks);
      } else {
        buf = Buffer.from(String(value ?? ''));
      }
      await fs.promises.writeFile(filePath, buf);
      await fs.promises.writeFile(metaPath, JSON.stringify({ httpMetadata: options.httpMetadata || {} }));
    },
    async delete(keyOrKeys) {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      for (const key of keys) {
        const filePath = resolveKey(key);
        await fs.promises.rm(filePath, { force: true }).catch(() => {});
        await fs.promises.rm(filePath + '.json', { force: true }).catch(() => {});
      }
    },
  };
}

// 6. Static Assets adapter
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function createAssetsFetcher(assetsDir) {
  function resolveAssetFile(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const rel = decoded.replace(/^\/+/, '');
    const candidates = rel === ''
      ? ['index.html']
      : [rel, `${rel}.html`, path.join(rel, 'index.html')];

    for (const candidate of candidates) {
      const abs = path.resolve(assetsDir, candidate);
      if (abs !== assetsDir && !abs.startsWith(assetsDir + path.sep)) continue;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return abs;
      }
    }
    return null;
  }

  return {
    async fetch(input) {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      let filePath = resolveAssetFile(url.pathname);
      let isSpaFallback = false;

      if (!filePath && !url.pathname.startsWith('/api/')) {
        const ext = path.extname(url.pathname);
        if (!ext || ext === '.html') {
          filePath = resolveAssetFile('/index.html');
          isSpaFallback = true;
        }
      }

      if (!filePath) {
        return new WorkerResponse('Not Found', { status: 404 });
      }

      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
      const headers = new Headers({
        'content-type': contentType,
        'content-length': String(stat.size),
        'etag': etag,
        'last-modified': stat.mtime.toUTCString(),
        'x-content-type-options': 'nosniff',
      });
      if (isSpaFallback || ext === '.html' || ext === '.js' || ext === '.css') {
        headers.set('cache-control', 'no-cache');
      } else if (url.pathname.startsWith('/media/') || url.pathname.startsWith('/assets/')) {
        headers.set('cache-control', 'public, max-age=86400');
      }

      if (req.method === 'HEAD') {
        return new WorkerResponse(null, { status: 200, headers });
      }
      const data = await fs.promises.readFile(filePath);
      return new WorkerResponse(data, { status: 200, headers });
    },
  };
}

// 7. Durable Object namespace + WebSocket adapter
function createChatRoomNamespace(ChatRoomClass, getEnv) {
  const rooms = new Map();

  function createRoomState(instanceRef) {
    const sockets = new Set();
    const socketTags = new Map();
    const kv = new Map();
    let autoResponse = null;
    let alarmTimer = null;
    let queue = Promise.resolve();

    const storage = {
      async get(key) {
        return kv.get(key);
      },
      async put(key, val) {
        kv.set(key, val);
      },
      async delete(key) {
        kv.delete(key);
      },
      async setAlarm(whenMs) {
        if (alarmTimer) clearTimeout(alarmTimer);
        const delay = Math.max(0, Number(whenMs) - Date.now());
        alarmTimer = setTimeout(() => {
          alarmTimer = null;
          if (typeof instanceRef.current?.alarm === 'function') {
            void instanceRef.current.alarm().catch((err) => console.error('Alarm error:', err));
          }
        }, delay);
      },
      async transaction(fn) {
        return fn(storage);
      },
    };

    const ctx = {
      storage,
      blockConcurrencyWhile(fn) {
        const next = queue.then(() => fn());
        queue = next.catch(() => {});
        return next;
      },
      acceptWebSocket(serverSocket, tags = []) {
        sockets.add(serverSocket);
        socketTags.set(serverSocket, new Set(tags));
        serverSocket._onDetach = () => {
          sockets.delete(serverSocket);
          socketTags.delete(serverSocket);
        };
      },
      setWebSocketAutoResponse(pair) {
        autoResponse = pair;
      },
      getWebSockets(tag) {
        if (!tag) return [...sockets];
        const matched = [];
        for (const ws of sockets) {
          if (socketTags.get(ws)?.has(tag)) matched.push(ws);
        }
        return matched;
      },
      _getAutoResponse() {
        return autoResponse;
      },
    };
    return ctx;
  }

  function getRoom(name) {
    if (!rooms.has(name)) {
      const ref = { current: null };
      const ctx = createRoomState(ref);
      const instance = new ChatRoomClass(ctx, getEnv());
      ref.current = instance;
      rooms.set(name, { instance, ctx });
    }
    return rooms.get(name);
  }

  return {
    idFromName(name) {
      return String(name);
    },
    get(id) {
      const { instance, ctx } = getRoom(String(id));
      return {
        fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          return instance.fetch(req).then((res) => {
            if (res && res.status === 101 && res.webSocket) {
              res._roomInstance = instance;
              res._roomCtx = ctx;
            }
            return res;
          });
        },
      };
    },
  };
}

// 8. Boot Worker and HTTP/WebSocket Server
const workerModule = await import('./worker/index.js');
const workerDefault = workerModule.default;
const ChatRoomClass = workerModule.ChatRoom;

const env = loadEnv();
env.DB = createD1Database(DB_PATH);
try {
  const persistedRoleRow = await env.DB.prepare("SELECT value FROM vdp_integrations WHERE name = 'design_preview_role'").first();
  if (persistedRoleRow && ['admin', 'procurement', 'vendor'].includes(String(persistedRoleRow.value))) {
    env.__activeDesignRole = String(persistedRoleRow.value);
  } else {
    env.__activeDesignRole = 'admin';
  }
} catch {
  env.__activeDesignRole = 'admin';
}
env.ASSETS = createAssetsFetcher(ASSETS_DIR);
env.FILES = createLocalFilesStore(FILES_DIR);
env.CHAT_ROOMS = createChatRoomNamespace(ChatRoomClass, () => env);

const executionContext = {
  waitUntil(promise) {
    Promise.resolve(promise).catch((err) => console.error('waitUntil error:', err));
  },
  passThroughOnException() {},
};

function toWebRequest(req) {
  const rawFwdHost = req.headers['x-forwarded-host'];
  const host = rawFwdHost ? String(rawFwdHost).split(',')[0].trim() : (req.headers.host || '127.0.0.1:3000');
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  let proto = fwdProto === 'https' ? 'https' : 'http';
  if (!fwdProto && typeof req.headers.origin === 'string') {
    try {
      const originUrl = new URL(req.headers.origin);
      if (originUrl.protocol === 'https:' && originUrl.host === host) {
        proto = 'https';
      }
    } catch {}
  }
  const url = new URL(req.url || '/', `${proto}://${host}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, String(v));
    }
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url.href, {
    method: req.method,
    headers,
    body: hasBody ? req : undefined,
    duplex: hasBody ? 'half' : undefined,
  });
}

const wss = new WebSocketServer({ noServer: true });

const server = http.createServer(async (req, res) => {
  try {
    const webReq = toWebRequest(req);
    const webRes = await workerDefault.fetch(webReq, env, executionContext);

    res.statusCode = webRes.status;
    const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
    for (const [k, v] of webRes.headers.entries()) {
      if (k.toLowerCase() === 'set-cookie') continue;
      res.setHeader(k, v);
    }
    if (setCookies.length) {
      res.setHeader('set-cookie', setCookies);
    }

    if (req.method === 'HEAD' || webRes.status === 204 || webRes.status === 304 || !webRes.body) {
      res.end();
      return;
    }

    const buf = Buffer.from(await webRes.arrayBuffer());
    res.end(buf);
  } catch (err) {
    console.error('Request error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
});

server.on('upgrade', async (req, socket, head) => {
  try {
    const webReq = toWebRequest(req);
    const webRes = await workerDefault.fetch(webReq, env, executionContext);

    if (webRes.status !== 101 || !webRes.webSocket) {
      const status = webRes.status || 400;
      const msg = await webRes.text().catch(() => 'WebSocket upgrade rejected');
      socket.write(`HTTP/1.1 ${status} Rejected\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${msg}`);
      socket.destroy();
      return;
    }

    const clientSocket = webRes.webSocket;
    const serverSocket = clientSocket._peer;
    const roomInstance = webRes._roomInstance;
    const roomCtx = webRes._roomCtx;

    wss.handleUpgrade(req, socket, head, (realWs) => {
      serverSocket._realWs = realWs;
      if (serverSocket._closed) {
        try {
          realWs.close(serverSocket._closeReason?.code || 1000, serverSocket._closeReason?.reason || '');
        } catch {}
        serverSocket._onDetach?.();
        return;
      }

      realWs.on('message', async (data, isBinary) => {
        const text = isBinary ? data : data.toString('utf8');
        const auto = roomCtx?._getAutoResponse?.();
        if (auto && !isBinary && text === auto.request) {
          realWs.send(auto.response);
          return;
        }
        if (typeof roomInstance?.webSocketMessage === 'function') {
          try {
            await roomInstance.webSocketMessage(serverSocket, text);
          } catch (err) {
            console.error('webSocketMessage error:', err);
          }
        }
      });

      realWs.on('close', () => {
        serverSocket._closed = true;
        serverSocket._onDetach?.();
        if (typeof roomInstance?.webSocketClose === 'function') {
          try { roomInstance.webSocketClose(serverSocket); } catch {}
        }
      });

      realWs.on('error', () => {
        serverSocket._closed = true;
        serverSocket._onDetach?.();
        if (typeof roomInstance?.webSocketError === 'function') {
          try { roomInstance.webSocketError(serverSocket); } catch {}
        }
      });
    });
  } catch (err) {
    console.error('Upgrade error:', err);
    socket.destroy();
  }
});

const PORT = Number(process.env.PORT || 3000);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
});
