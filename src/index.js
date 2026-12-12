#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ZohoBooks, TYPES, loadConfig, missingConfig, readAllowedFile } from './zoho.js';

const cfg = loadConfig();
const zoho = new ZohoBooks(cfg);
const typeEnum = z.enum(Object.keys(TYPES));

const server = new McpServer({ name: 'zoho-attachments', version: '0.2.0' });

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] });
const guard = (fn, opts) => async (args) => {
  const missing = missingConfig(cfg, opts);
  if (missing.length) return fail(`Not configured. Set: ${missing.join(', ')}`);
  try { return ok(await fn(args)); } catch (e) { return fail(e); }
};

server.registerTool('list_transaction_types', {
  description: 'List the Zoho Books transaction types files can be attached to, and whether each has been confirmed each one works.',
  inputSchema: {},
}, async () => ok(Object.entries(TYPES).map(([type, t]) => ({ type, confirmed: t.verified }))));

server.registerTool('find_transactions', {
  description: 'Search Zoho Books transactions of one type (newest first) so you can pick the right id to attach a file to. Use search_text for a number, vendor/customer name or reference; amount filters by exact total.',
  inputSchema: {
    type: typeEnum,
    search_text: z.string().optional().describe('Bill/invoice number, party name, reference, notes…'),
    date_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    date_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    amount: z.number().optional().describe('Exact total to match'),
    limit: z.number().int().min(1).max(100).default(25),
  },
}, guard(async ({ type, search_text, date_start, date_end, amount, limit }) =>
  zoho.search(type, { searchText: search_text, dateStart: date_start, dateEnd: date_end, amount, limit })));

server.registerTool('list_attachments', {
  description: 'Show the files already attached to a transaction.',
  inputSchema: { type: typeEnum, transaction_id: z.string() },
}, guard(({ type, transaction_id }) => zoho.listAttachments(type, transaction_id)));

// A file comes from a local path (inside ZOHO_ATTACH_ROOTS) or from WorkDrive (file_id).
const source = z.object({
  file_path: z.string().optional().describe('Local absolute path inside ZOHO_ATTACH_ROOTS'),
  workdrive_file_id: z.string().optional().describe('WorkDrive file id (from list_workdrive_files)'),
});
const loadFile = async ({ file_path, workdrive_file_id }) => {
  if (!!file_path === !!workdrive_file_id) throw new Error('Give exactly one of file_path or workdrive_file_id.');
  return workdrive_file_id ? zoho.downloadWorkDriveFile(workdrive_file_id) : readAllowedFile(cfg, file_path);
};

async function attachOne({ type, transaction_id, file_path, workdrive_file_id, can_send_in_mail, dry_run, move_to_processed }) {
  const file = await loadFile({ file_path, workdrive_file_id }); // validates source, type and size before touching Books
  const existing = await zoho.listAttachments(type, transaction_id);
  if (existing.documents.some((d) => d.file_name === file.name)) {
    return { status: 'skipped_already_attached', transaction: existing.transaction, file_name: file.name };
  }
  if (dry_run) return { status: 'dry_run_would_attach', transaction: existing.transaction, file_name: file.name, source: file.source };
  const res = await zoho.attach(type, transaction_id, { file, canSendInMail: can_send_in_mail });
  const after = await zoho.listAttachments(type, transaction_id);
  const confirmed = after.documents.some((d) => d.file_name === file.name);
  const out = { status: confirmed ? 'attached' : 'uploaded_but_not_confirmed', transaction: after.transaction, source: file.source, ...res, attachments_now: after.documents.length };
  // Only tidy the inbox once Books confirms the file is on the transaction. A failed move never undoes the attach.
  if (confirmed && workdrive_file_id && move_to_processed) {
    const folderId = zoho.processedFolderFor(after.transaction.date);
    if (!folderId) out.workdrive = { status: 'move_skipped', reason: `No processed folder configured for ${String(after.transaction.date).slice(0, 4) || 'this date'}` };
    else {
      try { out.workdrive = { status: 'moved_to_processed', ...(await zoho.moveWorkDriveFile(workdrive_file_id, folderId)) }; }
      catch (e) { out.workdrive = { status: 'move_failed', error: e.message }; }
    }
  }
  return out;
}

server.registerTool('list_workdrive_files', {
  description: 'List files in a WorkDrive folder (defaults to the receipts inbox folder). Read-only. Use the file_id with attach_file.',
  inputSchema: {
    folder_id: z.string().optional().describe('WorkDrive folder id; omit to use ZOHO_WORKDRIVE_INBOX_FOLDER_ID'),
    name_contains: z.string().optional(),
    limit: z.number().int().min(1).max(50).default(50),
  },
}, guard(({ folder_id, name_contains, limit }) => zoho.listWorkDriveFiles(folder_id, { nameContains: name_contains, limit })));

server.registerTool('attach_file', {
  description: 'Attach one file (WorkDrive file or local file) to one Zoho Books transaction. Skips if a file with the same name is already attached. Use dry_run first when unsure. Always confirm the transaction with find_transactions before attaching. A WorkDrive original is moved (never deleted) to the processed folder only after Books confirms the attachment.',
  inputSchema: {
    type: typeEnum,
    transaction_id: z.string(),
    ...source.shape,
    can_send_in_mail: z.boolean().default(false).describe('Include this file when the transaction is emailed'),
    dry_run: z.boolean().default(false),
    move_to_processed: z.boolean().default(true).describe('WorkDrive files only: after Books confirms the attachment, move the file to the processed folder (folder picked by the year of the transaction date via ZOHO_WORKDRIVE_PROCESSED_FOLDERS). Never happens on dry_run, skips or errors.'),
  },
}, guard((a) => attachOne(a)));

server.registerTool('attach_files_batch', {
  description: 'Attach several files to their transactions in one call. Each item is processed independently; failures do not stop the rest. Prefer dry_run=true first and review the matches.',
  inputSchema: {
    items: z.array(z.object({ type: typeEnum, transaction_id: z.string(), ...source.shape, can_send_in_mail: z.boolean().default(false) })).min(1).max(50),
    dry_run: z.boolean().default(false),
    move_to_processed: z.boolean().default(true),
  },
}, guard(async ({ items, dry_run, move_to_processed }) => {
  const results = [];
  for (const it of items) {
    const ref = it.workdrive_file_id ? `workdrive:${it.workdrive_file_id}` : it.file_path;
    try { results.push({ file: ref, ...(await attachOne({ ...it, dry_run, move_to_processed })) }); }
    catch (e) { results.push({ file: ref, status: 'error', error: e.message }); }
  }
  return results;
}));

// ---- Zoho CRM ------------------------------------------------------------------------------
const crmModuleArg = z.string().describe('CRM module API name, e.g. Leads, Contacts, Accounts, Deals');

server.registerTool('find_crm_records', {
  description: 'Search Zoho CRM records in one module by a word (name, email, phone, company) so you can pick the right id to attach a file to.',
  inputSchema: { module: crmModuleArg, word: z.string().min(2), limit: z.number().int().min(1).max(100).default(25) },
}, guard(({ module, word, limit }) => zoho.crmSearch(module, { word, limit }), { org: false }));

server.registerTool('list_crm_attachments', {
  description: 'Show the files already attached to a Zoho CRM record.',
  inputSchema: { module: crmModuleArg, record_id: z.string() },
}, guard(({ module, record_id }) => zoho.crmListAttachments(module, record_id), { org: false }));

async function attachToCrm({ module, record_id, file_path, workdrive_file_id, dry_run, move_to_processed }) {
  const file = await loadFile({ file_path, workdrive_file_id });
  const existing = await zoho.crmListAttachments(module, record_id);
  if (existing.some((d) => d.file_name === file.name)) return { status: 'skipped_already_attached', module, record_id, file_name: file.name };
  if (dry_run) return { status: 'dry_run_would_attach', module, record_id, file_name: file.name, source: file.source };
  const res = await zoho.crmAttach(module, record_id, { file });
  const after = await zoho.crmListAttachments(module, record_id);
  const confirmed = after.some((d) => d.file_name === file.name);
  const out = { status: confirmed ? 'attached' : 'uploaded_but_not_confirmed', module, record_id, source: file.source, ...res, attachments_now: after.length };
  // CRM records have no accounting date, so the processed folder is chosen by the current year.
  if (confirmed && workdrive_file_id && move_to_processed) {
    const folderId = zoho.processedFolderFor(new Date().toISOString());
    if (!folderId) out.workdrive = { status: 'move_skipped', reason: `No processed folder configured for ${new Date().getFullYear()}` };
    else {
      try { out.workdrive = { status: 'moved_to_processed', ...(await zoho.moveWorkDriveFile(workdrive_file_id, folderId)) }; }
      catch (e) { out.workdrive = { status: 'move_failed', error: e.message }; }
    }
  }
  return out;
}

server.registerTool('attach_file_to_crm', {
  description: 'Attach one file (WorkDrive file or local file) to a Zoho CRM record (lead, contact, account, deal, ...). Skips if a file with the same name is already attached. Use dry_run first; confirm the record with find_crm_records. A WorkDrive original is moved (never deleted) to the processed folder only after CRM confirms the attachment.',
  inputSchema: {
    module: crmModuleArg,
    record_id: z.string(),
    ...source.shape,
    dry_run: z.boolean().default(false),
    move_to_processed: z.boolean().default(true),
  },
}, guard((a) => attachToCrm(a), { org: false }));

server.registerTool('upload_to_documents', {
  description: 'Upload a file (WorkDrive or local) to the Zoho Books Documents inbox (not linked to a transaction yet).',
  inputSchema: source.shape,
}, guard(async (a) => zoho.uploadToDocuments(await loadFile(a))));

await server.connect(new StdioServerTransport());
