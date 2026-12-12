# Zoho Attachments MCP (Books + CRM)

Finds Zoho Books transactions or Zoho CRM records and attaches your files (receipts, supplier bills, contracts, statements) to them.
Zoho's stock Books MCP has no "attach file to bill / expense / invoice" tool; this fills that gap.

> Unlike the rest of `mco-ai-brain` (read-only v1), this server **writes** to Zoho Books.
> It is a separate package and is only used when you add it to your MCP client.

## Tools

| Tool | What it does |
|---|---|
| `list_transaction_types` | Supported types and which are confirmed working |
| `find_transactions` | Search a type by number/name/date/exact amount, newest first |
| `list_attachments` | Files already on a transaction |
| `list_workdrive_files` | List a WorkDrive folder (default: your receipts inbox) |
| `attach_file` | Attach one WorkDrive file (`workdrive_file_id`) or local file (`file_path`) (skips duplicates by file name, verifies afterwards, `dry_run` available) |
| `attach_files_batch` | Same for up to 50 files; each item succeeds or fails independently |
| `find_crm_records` | Search a CRM module (Leads, Contacts, Accounts, Deals, ...) by name, email, phone, company |
| `list_crm_attachments` | Files already on a CRM record |
| `attach_file_to_crm` | Attach a WorkDrive or local file to a CRM record (same duplicate check, dry run, verify and processed-folder move) |
| `upload_to_documents` | Put a file in the Books Documents inbox |

Types: bill, invoice, expense (receipt), creditnote, vendorcredit, estimate, salesorder, purchaseorder
(confirmed from Zoho docs) and journal, vendorpayment, customerpayment, banktransaction (**not yet confirmed** -
Zoho returns a clear error if an endpoint does not accept attachments).

## Zoho CRM

Uses the CRM v7 Attachments API with the same refresh token. The token needs the `ZohoCRM.modules.ALL` scope: if you set
up earlier without it, generate a new code with all four scopes and run `npm run setup` again. `ZOHO_BOOKS_ORG_ID` is not
needed for CRM tools. CRM records have no accounting date, so a moved WorkDrive file goes to the processed folder for the
current year. Any module API name works, including custom modules.

## Safety

- WorkDrive: list + download, plus one write: after Books confirms a file is on the transaction, the file is moved to the processed folder for the transaction's year (`ZOHO_WORKDRIVE_PROCESSED_FOLDERS="2026:id,2027:id"`, optional fallback `ZOHO_WORKDRIVE_PROCESSED_FOLDER_ID`) (set `move_to_processed: false` to skip). Never on `dry_run`, duplicates or errors; never deleted or renamed. A failed move is reported but does not undo the attach.
- Local files (optional) must sit inside `ZOHO_ATTACH_ROOTS` (symlinks resolved), so the server cannot upload arbitrary files from your machine.
- Allowed extensions only (pdf, images, Office, csv, txt); max 10 MB (Zoho's limit).
- Never attaches the same file name twice to a transaction.
- Credentials come from environment variables only; nothing is stored.

## Setup

Fastest: `npm install && npm run setup` - asks for the Self Client ID, secret and one-time code (typed locally, secret hidden),
gets the refresh token and writes `.env` with your WorkDrive folder ids. The manual steps below do the same by hand.

1. Zoho API Console -> Self Client -> generate a code with scope `ZohoBooks.fullaccess.all`, exchange it for a refresh token.
   Do it twice, or once with both scopes: `ZohoBooks.fullaccess.all`, `ZohoCRM.modules.ALL` and `WorkDrive.files.READ,WorkDrive.files.UPDATE`
   (WorkDrive needs its own refresh token -> `ZOHO_WORKDRIVE_REFRESH_TOKEN`).
   Folder id: open the inbox folder in WorkDrive; it is the last part of the URL.
2. `cp .env.example .env`, fill it in (never commit `.env`).
3. `npm install`
4. Register with your MCP client, e.g. Claude Code `.mcp.json`:

```json
{
  "mcpServers": {
    "zoho-books-attachments": {
      "command": "node",
      "args": ["mcp/zoho-books-attachments/src/index.js"],
      "env": {
        "ZOHO_BOOKS_CLIENT_ID": "...",
        "ZOHO_BOOKS_CLIENT_SECRET": "...",
        "ZOHO_BOOKS_REFRESH_TOKEN": "...",
        "ZOHO_BOOKS_ORG_ID": "YOUR_ORG_ID",
        "ZOHO_WORKDRIVE_REFRESH_TOKEN": "...",
        "ZOHO_WORKDRIVE_INBOX_FOLDER_ID": "...",
        "ZOHO_WORKDRIVE_PROCESSED_FOLDERS": "2026:...,2027:..."
      }
    }
  }
}
```

## Typical flow

"Attach `selikor-nov.pdf` from the inbox to the Selikor bill of 150.00" -> `list_workdrive_files` ->
`find_transactions` (bill, Selikor, amount 150) -> `attach_file` with `workdrive_file_id` and `dry_run: true` -> `attach_file`.

## Tests

`npm test` runs against a local mock of the Zoho API (no network, no real credentials), including the WorkDrive download path.
Not yet run against live Zoho Books/CRM/WorkDrive: do a first attach on a test bill. WorkDrive response
fields were coded from Zoho's docs; if a listing looks off, check `list_workdrive_files` output first.
