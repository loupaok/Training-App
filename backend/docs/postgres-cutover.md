# PostgreSQL cutover

This application stays on MySQL until this checklist is completed in a
maintenance window. The migration script reads MySQL only and creates a
separate PostgreSQL database; it never deletes or truncates MySQL data.

## 1. Prepare PostgreSQL

Create an empty database and set these environment variables for the backend
process that runs the migration:

```env
POSTGRES_HOST=localhost
POSTGRES_PORT=5432
POSTGRES_DB=coach_management_pg
POSTGRES_USER=postgres
POSTGRES_PASSWORD=use-a-strong-password
```

Keep the existing MySQL `DB_*` variables present for the migration source.

## 2. Backup and copy

1. Create and verify a MySQL backup with the existing backup procedure.
2. Stop writes to the application for the short copy window.
3. Run:

```bash
npm run db:migrate:postgres
npm run db:update:postgres
npm run db:verify:postgres
```

The verifier must report matching row counts before proceeding.

## 3. Run the PostgreSQL backend as a smoke test

Use a non-production port first:

```powershell
$env:PORT = '5011'
$env:DB_DIALECT = 'postgres'
$env:POSTGRES_ENABLE_CRONS = 'false'
npm run start
```

Check login, client dashboard, payments/receipts, update submission, media
uploads, plans and an admin settings save. Do not enable scheduled jobs during
this test.

## 4. Switch production

After the smoke test succeeds, change only the deployed backend environment:

```env
DB_DIALECT=postgres
POSTGRES_ENABLE_CRONS=true
```

Restart the backend and verify `/api/branding`, login and the scheduled-job
health logs. MySQL remains intact and is the rollback source.

## Rollback

Set `DB_DIALECT=mysql`, restart the backend, and investigate the PostgreSQL
issue. No data is removed from MySQL by this process.
