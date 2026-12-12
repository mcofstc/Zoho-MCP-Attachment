import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ZohoBooks, loadConfig, readAllowedFile, missingConfig } from '../src/zoho.js';

async function startMock() {
  const state = { docs: [], uploads: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('latin1');
    const u = new URL(req.url, 'http://x');
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/oauth/v2/token') return send({ access_token: 'tok', expires_in: 3600 });
    assert.match(req.headers.authorization, /^Zoho-oauthtoken tok/);
    if (u.pathname === '/api/v1/files/FOLDER/files')
      return send({ data: [{ id: 'f1', attributes: { name: 'selikor-nov.pdf', is_folder: false, storage_info: { size_in_bytes: 12 } } }, { id: 'sub', attributes: { name: 'old', is_folder: true } }] });
    if (req.method === 'PATCH' && u.pathname === '/api/v1/files/f1') { state.moves = (state.moves || []).concat(JSON.parse(body)); return send({ data: {} }); }
    if (u.pathname === '/api/v1/files/f1')
      return send({ data: { id: 'f1', attributes: { name: 'selikor-nov.pdf', is_folder: false, storage_info: { size_in_bytes: 12 } } } });
    if (u.pathname === '/api/v1/files/big')
      return send({ data: { id: 'big', attributes: { name: 'big.pdf', is_folder: false, storage_info: { size_in_bytes: 99999999 } } } });
    if (u.pathname === '/api/v1/files/exe')
      return send({ data: { id: 'exe', attributes: { name: 'x.exe', is_folder: false, storage_info: { size_in_bytes: 5 } } } });
    if (u.pathname === '/v1/workdrive/download/f1') { res.writeHead(200); return res.end('%PDF-wd-data'); }
    assert.equal(u.searchParams.get('organization_id'), 'ORG1');
    if (req.method === 'GET' && u.pathname === '/books/v3/bills')
      return send({ code: 0, bills: [{ bill_id: '11', bill_number: 'B-1', vendor_name: 'Selikor', total: 150, date: '2026-11-01' }, { bill_id: '12', bill_number: 'B-2', vendor_name: 'Selikor', total: 99 }] });
    if (req.method === 'GET' && u.pathname === '/books/v3/bills/11')
      return send({ code: 0, bill: { bill_id: '11', bill_number: 'B-1', vendor_name: 'Selikor', total: 150, documents: state.docs } });
    if (req.method === 'POST' && u.pathname === '/books/v3/bills/11/attachment') {
      state.uploads.push(body);
      const name = /filename="([^"]+)"/.exec(body)[1];
      state.docs.push({ document_id: 'd1', file_name: name });
      return send({ code: 0, message: 'The document has been uploaded.' });
    }
    return send({ code: 1002, message: 'not found' }, 404);
  });
  await new Promise((r) => server.listen(0, r));
  return { server, state, base: `http://127.0.0.1:${server.address().port}` };
}

test('search, attach, dedupe, and path guard', async () => {
  const { server, state, base } = await startMock();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attach-'));
  await fs.writeFile(path.join(dir, 'receipt.pdf'), '%PDF-1.4 test');
  const cfg = loadConfig({ ZOHO_BOOKS_CLIENT_ID: 'a', ZOHO_BOOKS_CLIENT_SECRET: 'b', ZOHO_BOOKS_REFRESH_TOKEN: 'c', ZOHO_BOOKS_ORG_ID: 'ORG1', ZOHO_ACCOUNTS_BASE_URL: base, ZOHO_API_BASE_URL: base, ZOHO_ATTACH_ROOTS: dir, ZOHO_WORKDRIVE_REFRESH_TOKEN: 'wd', ZOHO_WORKDRIVE_API_BASE_URL: base, ZOHO_WORKDRIVE_DOWNLOAD_BASE_URL: base, ZOHO_WORKDRIVE_INBOX_FOLDER_ID: 'FOLDER', ZOHO_WORKDRIVE_PROCESSED_FOLDER_ID: 'DONE', ZOHO_WORKDRIVE_PROCESSED_FOLDERS: '2026:P26, 2027:P27' });
  const z = new ZohoBooks(cfg);
  try {
    const hits = await z.search('bill', { searchText: 'Selikor', amount: 150 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, '11');

    const r = await z.attach('bill', '11', { file: await readAllowedFile(cfg, path.join(dir, 'receipt.pdf')) });
    assert.equal(r.file_name, 'receipt.pdf');
    assert.match(state.uploads[0], /name="attachment"; filename="receipt.pdf"/);
    assert.match(state.uploads[0], /%PDF-1.4 test/);

    const list = await z.listAttachments('bill', '11');
    assert.equal(list.documents[0].file_name, 'receipt.pdf');

    // outside allowed root
    await assert.rejects(readAllowedFile(cfg, '/etc/passwd'), /outside the allowed folders/);
    // bad extension
    await fs.writeFile(path.join(dir, 'x.exe'), 'x');
    await assert.rejects(readAllowedFile(cfg, path.join(dir, 'x.exe')), /not allowed/);
    // symlink escape
    await fs.symlink('/etc/passwd', path.join(dir, 'link.pdf'));
    await assert.rejects(readAllowedFile(cfg, path.join(dir, 'link.pdf')), /outside the allowed folders/);
    // WorkDrive: list inbox (default folder), download, attach
    const files = await z.listWorkDriveFiles();
    assert.equal(files.length, 2);
    assert.equal(files[0].file_id, 'f1');
    assert.equal(files[1].is_folder, true);
    const wd = await z.downloadWorkDriveFile('f1');
    assert.equal(wd.name, 'selikor-nov.pdf');
    assert.equal(wd.data.toString(), '%PDF-wd-data');
    await z.attach('bill', '11', { file: wd });
    assert.match(state.uploads[1], /filename="selikor-nov.pdf"/);
    assert.match(state.uploads[1], /%PDF-wd-data/);
    assert.equal(z.processedFolderFor('2026-11-01'), 'P26');
    assert.equal(z.processedFolderFor('2027-01-05'), 'P27');
    assert.equal(z.processedFolderFor('2025-12-31'), 'DONE'); // falls back to the default folder
    assert.deepEqual(await z.moveWorkDriveFile('f1'), { moved_to: 'DONE' });
    assert.equal(state.moves[0].data.attributes.parent_id, 'DONE');
    assert.equal(state.moves[0].data.type, 'files');
    await assert.rejects(z.downloadWorkDriveFile('big'), /at most 10 MB/);
    await assert.rejects(z.downloadWorkDriveFile('exe'), /not allowed/);
    // API error surfaces
    await assert.rejects(z.get('bill', '999'), /not found/);
  } finally { server.close(); }
});

test('CRM: search, list, attach with a duplicate check', async () => {
  const uploads = []; const docs = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('latin1');
    const u = new URL(req.url, 'http://x');
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/oauth/v2/token') return send({ access_token: 'tok', expires_in: 3600 });
    assert.match(req.headers.authorization, /^Zoho-oauthtoken tok/);
    if (u.pathname === '/crm/v7/Contacts/search') {
      if (u.searchParams.get('word') === 'nobody') { res.writeHead(204); return res.end(); }
      return send({ data: [{ id: 'c1', Full_Name: 'Ann Lee', Email: 'ann@x.com', Account_Name: { name: 'Acme' }, Owner: { name: 'Angelo' } }] });
    }
    if (req.method === 'GET' && u.pathname === '/crm/v7/Contacts/c1/Attachments') {
      assert.equal(u.searchParams.get('fields'), 'id,File_Name,Size');
      return docs.length ? send({ data: docs }) : (res.writeHead(204), res.end());
    }
    if (req.method === 'POST' && u.pathname === '/crm/v7/Contacts/c1/Attachments') {
      uploads.push(body); docs.push({ id: 'a1', File_Name: /filename="([^"]+)"/.exec(body)[1], Size: 5 });
      return send({ data: [{ code: 'SUCCESS', status: 'success', message: 'attachment uploaded successfully', details: { id: 'a1' } }] });
    }
    return send({ data: [{ code: 'INVALID_DATA', status: 'error', message: 'invalid record' }] }, 400);
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crm-'));
  await fs.writeFile(path.join(dir, 'contract.pdf'), '%PDF-crm');
  const cfg = loadConfig({ ZOHO_BOOKS_CLIENT_ID: 'a', ZOHO_BOOKS_CLIENT_SECRET: 'b', ZOHO_BOOKS_REFRESH_TOKEN: 'c', ZOHO_ACCOUNTS_BASE_URL: base, ZOHO_API_BASE_URL: base, ZOHO_ATTACH_ROOTS: dir });
  const z = new ZohoBooks(cfg);
  try {
    assert.deepEqual(missingConfig(cfg, { org: false }), []); // CRM does not need a Books org id
    const hits = await z.crmSearch('Contacts', { word: 'Ann' });
    assert.equal(hits[0].name, 'Ann Lee');
    assert.equal(hits[0].owner, 'Angelo');
    assert.deepEqual(await z.crmSearch('Contacts', { word: 'nobody' }), []);
    assert.deepEqual(await z.crmListAttachments('Contacts', 'c1'), []); // 204 -> empty
    const r = await z.crmAttach('Contacts', 'c1', { file: await readAllowedFile(cfg, path.join(dir, 'contract.pdf')) });
    assert.equal(r.attachment_id, 'a1');
    assert.match(uploads[0], /name="file"; filename="contract.pdf"/);
    assert.equal((await z.crmListAttachments('Contacts', 'c1'))[0].file_name, 'contract.pdf');
    await assert.rejects(z.crmListAttachments('Contacts; DROP', 'c1'), /Invalid CRM module/);
    await assert.rejects(z.crmListAttachments('Leads', 'zz'), /invalid record/);
  } finally { server.close(); }
});
