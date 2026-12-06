-- 2026-12-06: MemberFrame's own plans move from the platform Stripe account to Paddle Billing
-- (memberframe/docs/stripe-to-paddle-changes-requirement.md). Additive: the Stripe columns stay
-- for rows written before, and the creators' own gateways (member payments) are unchanged.
-- Plain ADD COLUMN (no IF NOT EXISTS): that form is MariaDB only and fails on MySQL 8.
ALTER TABLE `users`
  ADD COLUMN `paddle_customer_id` VARCHAR(64) NULL,
  ADD UNIQUE INDEX `users_paddle_customer_id_key` (`paddle_customer_id`);

ALTER TABLE `plugin_subscriptions`
  ADD COLUMN `paddle_transaction_id` VARCHAR(64) NULL AFTER `stripe_price_id`,
  ADD COLUMN `paddle_subscription_id` VARCHAR(64) NULL AFTER `paddle_transaction_id`,
  ADD COLUMN `paddle_price_id` VARCHAR(64) NULL AFTER `paddle_subscription_id`,
  ADD UNIQUE INDEX `plugin_subscriptions_paddle_transaction_id_key` (`paddle_transaction_id`),
  ADD UNIQUE INDEX `plugin_subscriptions_paddle_subscription_id_key` (`paddle_subscription_id`);

ALTER TABLE `plugin_payments`
  ADD COLUMN `paddle_transaction_id` VARCHAR(64) NULL AFTER `stripe_payment_intent_id`,
  ADD UNIQUE INDEX `plugin_payments_paddle_transaction_id_key` (`paddle_transaction_id`);

ALTER TABLE `platform_webhook_events`
  MODIFY `stripe_event_id` VARCHAR(255) NULL,
  ADD COLUMN `paddle_event_id` VARCHAR(255) NULL AFTER `stripe_event_id`,
  ADD UNIQUE INDEX `platform_webhook_events_paddle_event_id_key` (`paddle_event_id`);
