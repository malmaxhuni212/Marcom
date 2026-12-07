ALTER TABLE "message_drafts" DROP CONSTRAINT IF EXISTS "message_drafts_channel_check";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_admin" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "can_use_paid_models" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "message_drafts" ADD COLUMN IF NOT EXISTS "is_primary" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "message_drafts" ADD CONSTRAINT "message_drafts_channel_check" CHECK ("message_drafts"."channel" in ('email', 'linkedin', 'instagram', 'x', 'facebook', 'whatsapp', 'contact_form', 'website_form', 'other', 'multi_channel'));--> statement-breakpoint
UPDATE "users"
SET "is_admin" = true, "can_use_paid_models" = true
WHERE "id" = '10000000-0000-4000-8000-000000000002'
   OR "email_normalized" LIKE 'shared-pilot-%@invalid.local';
