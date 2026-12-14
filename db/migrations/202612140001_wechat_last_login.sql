-- migrate:up
-- A verified login, never inferred from registration, activity or a token refresh.
ALTER TABLE wechat_identity ADD COLUMN last_login_at timestamptz;

-- migrate:down
ALTER TABLE wechat_identity DROP COLUMN last_login_at;
