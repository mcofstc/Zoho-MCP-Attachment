// Minimal Zoho Books v3 client: OAuth refresh-token flow + the few calls we need.
import fs from 'node:fs/promises';
import path from 'node:path';

// transaction type -> how Zoho exposes it.
//   segment:   URL segment under /books/v3
//   listKey:   key holding the array in the list response
//   detailKey: key holding the object in the detail response
//   field:     multipart field name Zoho expects for the file
//   verified:  false = endpoint taken from Zoho docs but not confirmed live yet
export const TYPES = {
  bill:            { segment: 'bills',            listKey: 'bills',            detailKey: 'bill',            field: 'attachment', path: 'attachment', verified: true },
  invoice:         { segment: 'invoices',         listKey: 'invoices',         detailKey: 'invoice',         field: 'attachment', path: 'attachment', verified: true },
  expense:         { segment: 'expenses',         listKey: 'expenses',         detailKey: 'expense',         field: 'receipt',    path: 'receipt',    verified: true },
  creditnote:      { segment: 'creditnotes',      listKey: 'creditnotes',      detailKey: 'creditnote',      field: 'attachment', path: 'attachment', verified: true },
  vendorcredit:    { segment: 'vendorcredits',    listKey: 'vendor_credits',   detailKey: 'vendor_credit',   field: 'attachment', path: 'attachment', verified: true },
  estimate:        { segment: 'estimates',        listKey: 'estimates',        detailKey: 'estimate',        field: 'attachment', path: 'attachment', verified: true },
  salesorder:      { segment: 'salesorders',      listKey: 'salesorders',      detailKey: 'salesorder',      field: 'attachment', path: 'attachment', verified: true },
  purchaseorder:   { segment: 'purchaseorders',   listKey: 'purchaseorders',   detailKey: 'purchaseorder',   field: 'attachment', path: 'attachment', verified: true },
  journal:         { segment: 'journals',         listKey: 'journals',         detailKey: 'journal',         field: 'attachment', path: 'attachment', verified: false },
  vendorpayment:   { segment: 'vendorpayments',   listKey: 'vendorpayments',   detailKey: 'payment',         field: 'attachment', path: 'attachment', verified: false },
  customerpayment: { segment: 'customerpayments', listKey: 'customerpayments', detailKey: 'payment',         field: 'attachment', path: 'attachment', verified: false },
  banktransaction: { segment: 'banktransactions', listKey: 'banktransactions', detailKey: 'banktransaction', field: 'attachment', path: 'attachment', verified: false },
};

export const MAX_BYTES = 10 * 1024 * 1024; // Zoho Books limit per file
export const ALLOWED_EXT = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.tif', '.tiff', '.heic',
  '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.ppt', '.pptx',
]);
const MIME = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.heic': 'image/heic',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv', '.txt': 'text/plain', '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function loadConfig(env = process.env) {
  const cfg = {
    clientId: env.ZOHO_BOOKS_CLIENT_ID || '',
    clientSecret: env.ZOHO_BOOKS_CLIENT_SECRET || '',
    refreshToken: env.ZOHO_BOOKS_REFRESH_TOKEN || '',
    orgId: env.ZOHO_BOOKS_ORG_ID || '',
    accountsBase: (env.ZOHO_ACCOUNTS_BASE_URL || 'https://accounts.zoho.com').replace(/\/$/, ''),
    apiBase: (env.ZOHO_API_BASE_URL || 'https://www.zohoapis.com').replace(/\/$/, ''),
    // Only files inside these folders can be uploaded (comma separated absolute paths).
    crmApiBase: (env.ZOHO_CRM_API_BASE_URL || env.ZOHO_API_BASE_URL || 'https://www.zohoapis.com').replace(/\/$/, ''),
    crmRefreshToken: env.ZOHO_CRM_REFRESH_TOKEN || env.ZOHO_BOOKS_REFRESH_TOKEN || '',
    wdClientId: env.ZOHO_WORKDRIVE_CLIENT_ID || env.ZOHO_BOOKS_CLIENT_ID || '',
    wdClientSecret: env.ZOHO_WORKDRIVE_CLIENT_SECRET || env.ZOHO_BOOKS_CLIENT_SECRET || '',
    wdRefreshToken: env.ZOHO_WORKDRIVE_REFRESH_TOKEN || '',
    wdApiBase: (env.ZOHO_WORKDRIVE_API_BASE_URL || 'https://workdrive.zoho.com').replace(/\/$/, ''),
    wdDownloadBase: (env.ZOHO_WORKDRIVE_DOWNLOAD_BASE_URL || 'https://download.zoho.com').replace(/\/$/, ''),
    wdProcessedFolderId: env.ZOHO_WORKDRIVE_PROCESSED_FOLDER_ID || '',
    // "2026:folderId,2027:folderId" - processed folder chosen by the year of the Books transaction date
    wdProcessedByYear: Object.fromEntries((env.ZOHO_WORKDRIVE_PROCESSED_FOLDERS || '').split(',').map((p) => p.trim().split(':')).filter((p) => p.length === 2 && p[0] && p[1])),
    wdInboxFolderId: env.ZOHO_WORKDRIVE_INBOX_FOLDER_ID || '',
    allowedRoots: (env.ZOHO_ATTACH_ROOTS || '').split(',').map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p)),
  };
  return cfg;
}

export function missingConfig(cfg, { org = true } = {}) {
  const m = [];
  if (!cfg.clientId) m.push('ZOHO_BOOKS_CLIENT_ID');
  if (!cfg.clientSecret) m.push('ZOHO_BOOKS_CLIENT_SECRET');
  if (!cfg.refreshToken) m.push('ZOHO_BOOKS_REFRESH_TOKEN');
  if (org && !cfg.orgId) m.push('ZOHO_BOOKS_ORG_ID');
  return m;
}

export const hasLocalRoots = (cfg) => cfg.allowedRoots.length > 0;
export const hasWorkDrive = (cfg) => Boolean(cfg.wdRefreshToken && cfg.wdClientId && cfg.wdClientSecret);

export class ZohoBooks {
  constructor(cfg, fetchImpl = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.tokens = {};
  }

  accessToken(kind = 'books') { return this.#token(kind); }

  async #token(kind) {
    const cached = this.tokens[kind];
    if (cached && Date.now() < cached.expiresAt - 60_000) return cached.value;
    const wd = kind === 'workdrive';
    const body = new URLSearchParams({
      refresh_token: wd ? this.cfg.wdRefreshToken : kind === 'crm' ? this.cfg.crmRefreshToken : this.cfg.refreshToken,
      client_id: wd ? this.cfg.wdClientId : this.cfg.clientId,
      client_secret: wd ? this.cfg.wdClientSecret : this.cfg.clientSecret,
      grant_type: 'refresh_token',
    });
    const res = await this.fetch(`${this.cfg.accountsBase}/oauth/v2/token`, { method: 'POST', body });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      throw new Error(`Zoho ${kind} token refresh failed: ${json.error || res.status}`);
    }
    this.tokens[kind] = { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 };
    return json.access_token;
  }

  async #wdFetch(url, init = {}) {
    if (!hasWorkDrive(this.cfg)) throw new Error('WorkDrive is not configured. Set ZOHO_WORKDRIVE_REFRESH_TOKEN (scope WorkDrive.files.READ).');
    const res = await this.fetch(url, { ...init, headers: { Authorization: `Zoho-oauthtoken ${await this.#token('workdrive')}`, Accept: 'application/vnd.api+json', ...init.headers } });
    if (!res.ok) {
      const j = await res.clone().json().catch(() => ({}));
      throw new Error(`WorkDrive request failed (${res.status}): ${j.errors?.[0]?.title || j.message || res.statusText}`);
    }
    return res;
  }

  async listWorkDriveFiles(folderId, { nameContains, limit = 50 } = {}) {
    const id = folderId || this.cfg.wdInboxFolderId;
    if (!id) throw new Error('No folder_id given and ZOHO_WORKDRIVE_INBOX_FOLDER_ID is not set.');
    const url = new URL(`${this.cfg.wdApiBase}/api/v1/files/${encodeURIComponent(id)}/files`);
    url.searchParams.set('page[limit]', String(Math.min(limit, 50)));
    const json = await (await this.#wdFetch(url)).json();
    let rows = (json.data || []).map((d) => ({
      file_id: d.id,
      name: d.attributes?.name,
      is_folder: d.attributes?.is_folder ?? d.attributes?.type === 'folder',
      size_bytes: d.attributes?.storage_info?.size_in_bytes ?? d.attributes?.storage_info?.size,
      modified: d.attributes?.modified_time,
    }));
    if (nameContains) rows = rows.filter((r) => (r.name || '').toLowerCase().includes(nameContains.toLowerCase()));
    return rows;
  }

  processedFolderFor(date) {
    const year = String(date || '').slice(0, 4);
    return this.cfg.wdProcessedByYear[year] || this.cfg.wdProcessedFolderId || '';
  }

  // Move a WorkDrive file into the processed folder. The only write we make to WorkDrive.
  async moveWorkDriveFile(fileId, folderId = this.cfg.wdProcessedFolderId) {
    if (!folderId) throw new Error('ZOHO_WORKDRIVE_PROCESSED_FOLDER_ID is not set.');
    await this.#wdFetch(`${this.cfg.wdApiBase}/api/v1/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/vnd.api+json' },
      body: JSON.stringify({ data: { attributes: { parent_id: folderId }, type: 'files' } }),
    });
    return { moved_to: folderId };
  }

  // Download a WorkDrive file into memory, applying the same type/size rules as local files.
  async downloadWorkDriveFile(fileId) {
    const meta = await (await this.#wdFetch(`${this.cfg.wdApiBase}/api/v1/files/${encodeURIComponent(fileId)}`)).json();
    const a = meta.data?.attributes || {};
    if (!a.name) throw new Error(`WorkDrive file ${fileId} not found.`);
    if (a.is_folder || a.type === 'folder') throw new Error(`${a.name} is a folder, not a file.`);
    const size = a.storage_info?.size_in_bytes ?? a.storage_info?.size;
    const { ext, mime } = checkFile(a.name, size);
    const res = await this.#wdFetch(`${this.cfg.wdDownloadBase}/v1/workdrive/download/${encodeURIComponent(fileId)}`);
    const data = Buffer.from(await res.arrayBuffer());
    checkFile(a.name, data.length);
    return { name: a.name, data, mime, ext, source: `workdrive:${fileId}` };
  }

  // ---- Zoho CRM ----------------------------------------------------------------------------
  // Needs scope ZohoCRM.modules.ALL on the refresh token (or ZOHO_CRM_REFRESH_TOKEN).
  async crmRequest(method, apiPath, { query = {}, form } = {}) {
    const url = new URL(`${this.cfg.crmApiBase}/crm/v7${apiPath}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const res = await this.fetch(url, { method, headers: { Authorization: `Zoho-oauthtoken ${await this.#token('crm')}` }, body: form });
    if (res.status === 204) return {}; // CRM answers "no content" for empty searches/lists
    const json = await res.json().catch(() => ({}));
    const item = json.data?.[0];
    if (!res.ok || (item && item.status === 'error')) {
      throw new Error(`Zoho CRM ${method} ${apiPath} failed: ${item?.message || json.message || res.status} (${item?.code || json.code || res.status})`);
    }
    return json;
  }

  async crmSearch(module, { word, limit = 25 }) {
    const m = crmModule(module);
    const json = await this.crmRequest('GET', `/${m}/search`, { query: { word, per_page: Math.min(Math.max(limit, 1), 200) } });
    return (json.data || []).slice(0, limit).map((r) => crmSummary(m, r));
  }

  async crmListAttachments(module, id) {
    const m = crmModule(module);
    const json = await this.crmRequest('GET', `/${m}/${encodeURIComponent(id)}/Attachments`, { query: { fields: 'id,File_Name,Size' } });
    return (json.data || []).map((d) => ({ attachment_id: d.id, file_name: d.File_Name, size: d.Size }));
  }

  async crmAttach(module, id, { file }) {
    const m = crmModule(module);
    const form = new FormData();
    form.append('file', new Blob([file.data], { type: file.mime }), file.name);
    const json = await this.crmRequest('POST', `/${m}/${encodeURIComponent(id)}/Attachments`, { form });
    const item = json.data?.[0] || {};
    return { file_name: file.name, bytes: file.data.length, attachment_id: item.details?.id, zoho_message: item.message };
  }

  async request(method, apiPath, { query = {}, form } = {}) {
    const url = new URL(`${this.cfg.apiBase}/books/v3${apiPath}`);
    url.searchParams.set('organization_id', this.cfg.orgId);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const res = await this.fetch(url, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${await this.accessToken()}` },
      body: form,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || (json.code !== undefined && json.code !== 0)) {
      throw new Error(`Zoho Books ${method} ${apiPath} failed: ${json.message || res.status} (code ${json.code ?? res.status})`);
    }
    return json;
  }

  async search(type, { searchText, dateStart, dateEnd, amount, limit = 25 }) {
    const t = typeInfo(type);
    const json = await this.request('GET', `/${t.segment}`, {
      query: { search_text: searchText, date_start: dateStart, date_end: dateEnd, per_page: Math.min(Math.max(limit, 1), 200), sort_column: 'date', sort_order: 'D' },
    });
    let rows = json[t.listKey] || [];
    if (amount !== undefined) rows = rows.filter((r) => Math.abs(Number(r.total ?? r.amount ?? 0) - amount) < 0.005);
    return rows.slice(0, limit).map((r) => summarize(type, r));
  }

  async get(type, id) {
    const t = typeInfo(type);
    const json = await this.request('GET', `/${t.segment}/${encodeURIComponent(id)}`);
    return json[t.detailKey] || {};
  }

  async listAttachments(type, id) {
    const obj = await this.get(type, id);
    const docs = obj.documents || (obj.receipt_name ? [{ file_name: obj.receipt_name }] : []);
    return { transaction: summarize(type, obj), documents: docs.map((d) => ({ document_id: d.document_id, file_name: d.file_name, file_size: d.file_size_formatted || d.file_size })) };
  }

  async attach(type, id, { file, canSendInMail = false }) {
    const t = typeInfo(type);
    const form = new FormData();
    form.append(t.field, new Blob([file.data], { type: file.mime }), file.name);
    if (t.field === 'attachment') form.append('can_send_in_mail', String(Boolean(canSendInMail)));
    const json = await this.request('POST', `/${t.segment}/${encodeURIComponent(id)}/${t.path}`, { form });
    return { file_name: file.name, bytes: file.data.length, zoho_message: json.message };
  }

  async uploadToDocuments(file) {
    const form = new FormData();
    form.append('file', new Blob([file.data], { type: file.mime }), file.name);
    const json = await this.request('POST', '/documents', { form });
    return { file_name: file.name, bytes: file.data.length, zoho_message: json.message, documents: json.documents };
  }
}

export function crmModule(module) {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(module || '')) throw new Error(`Invalid CRM module "${module}". Use the API name, e.g. Leads, Contacts, Accounts, Deals.`);
  return module;
}

export function crmSummary(module, r) {
  const nameOf = (v) => (v && typeof v === 'object' ? v.name : v);
  return {
    module,
    id: r.id,
    name: r.Full_Name || nameOf(r.Account_Name) || r.Deal_Name || r.Subject || r.Company || r.Product_Name || r.Vendor_Name || r.Name || '',
    email: r.Email || '',
    phone: r.Phone || r.Mobile || '',
    owner: nameOf(r.Owner) || '',
    created: r.Created_Time || '',
  };
}

export function typeInfo(type) {
  const t = TYPES[type];
  if (!t) throw new Error(`Unknown transaction type "${type}". Use one of: ${Object.keys(TYPES).join(', ')}`);
  return t;
}

export function summarize(type, r) {
  const t = TYPES[type];
  return {
    type,
    id: r[`${t.detailKey}_id`] || r.transaction_id || r.payment_id || r.journal_id || r.expense_id || r.bill_id || r.invoice_id || r.id,
    number: r.bill_number || r.invoice_number || r.creditnote_number || r.vendor_credit_number || r.estimate_number || r.salesorder_number || r.purchaseorder_number || r.payment_number || r.journal_number || r.reference_number || r.reference_no || '',
    party: r.vendor_name || r.customer_name || r.paid_through_account_name || r.payee || '',
    date: r.date || '',
    total: r.total ?? r.amount ?? undefined,
    currency: r.currency_code || '',
    status: r.status || '',
    description: r.description || r.notes || '',
  };
}

export function checkFile(name, size) {
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) throw new Error(`File type "${ext || 'none'}" is not allowed. Allowed: ${[...ALLOWED_EXT].join(' ')}`);
  if (size > MAX_BYTES) throw new Error(`${name} is ${(size / 1048576).toFixed(1)} MB; Zoho Books allows at most 10 MB per file.`);
  return { ext, mime: MIME[ext] || 'application/octet-stream' };
}

export async function readAllowedFile(cfg, filePath) {
  if (!cfg.allowedRoots.length) throw new Error('Local files are disabled: set ZOHO_ATTACH_ROOTS, or use a WorkDrive file_id.');
  const real = await fs.realpath(path.resolve(filePath)).catch(() => { throw new Error(`File not found: ${filePath}`); });
  const roots = await Promise.all(cfg.allowedRoots.map((r) => fs.realpath(r).catch(() => r)));
  if (!roots.some((r) => real === r || real.startsWith(r + path.sep))) {
    throw new Error(`Refusing to upload ${path.basename(real)}: it is outside the allowed folders (ZOHO_ATTACH_ROOTS).`);
  }
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
  const { ext, mime } = checkFile(path.basename(real), stat.size);
  return { name: path.basename(real), data: await fs.readFile(real), mime, ext, source: 'local' };
}
