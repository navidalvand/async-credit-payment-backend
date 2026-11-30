-- Each query must return zero rows. Run on a consistent snapshot.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Every aggregate balance must equal credits minus debits in the ledger.
SELECT u.id, u.balance, COALESCE(SUM(CASE WHEN t.type='CREDIT' THEN t.amount ELSE -t.amount END),0) AS ledger_balance
FROM users u LEFT JOIN transactions t ON t.user_id=u.id GROUP BY u.id,u.balance
HAVING u.balance <> COALESCE(SUM(CASE WHEN t.type='CREDIT' THEN t.amount ELSE -t.amount END),0);

-- 2. A successful payment must have one matching debit; other states must have none.
SELECT p.id,p.status,t.id AS debit_id FROM payment_requests p LEFT JOIN transactions t ON t.payment_id=p.id
WHERE (p.status='SUCCEEDED' AND (t.id IS NULL OR t.user_id<>p.user_id OR t.amount<>p.amount OR t.reference<>p.reference))
OR (p.status<>'SUCCEEDED' AND t.id IS NOT NULL);

-- 3. Every queued generation must have a durable publication intent.
SELECT p.id,p.attempt FROM payment_requests p LEFT JOIN outbox o ON o.payment_id=p.id AND o.attempt=p.attempt
WHERE p.status='QUEUED' AND o.id IS NULL;

COMMIT;
