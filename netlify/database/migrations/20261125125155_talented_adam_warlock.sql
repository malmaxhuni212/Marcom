CREATE TABLE IF NOT EXISTS "workspace_invitations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"invited_by_membership_id" uuid NOT NULL,
	"email_normalized" varchar(320),
	"role" varchar(24) NOT NULL,
	"token_hash" char(64) NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_invitations_role_check" CHECK ("workspace_invitations"."role" in ('owner', 'editor', 'viewer')),
	CONSTRAINT "workspace_invitations_uses_check" CHECK ("workspace_invitations"."max_uses" >= 1 and "workspace_invitations"."use_count" >= 0 and "workspace_invitations"."use_count" <= "workspace_invitations"."max_uses")
);
--> statement-breakpoint
UPDATE "workspace_memberships" SET "role" = 'owner' WHERE "role" = 'admin';--> statement-breakpoint
ALTER TABLE "workspace_memberships" DROP CONSTRAINT IF EXISTS "workspace_memberships_role_check";--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_invited_by_fk" FOREIGN KEY ("workspace_id","invited_by_membership_id") REFERENCES "public"."workspace_memberships"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_invitations_token_hash_unique" ON "workspace_invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_invitations_workspace_active_idx" ON "workspace_invitations" USING btree ("workspace_id","expires_at") WHERE "workspace_invitations"."revoked_at" is null;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_role_check" CHECK ("workspace_memberships"."role" in ('owner', 'editor', 'viewer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;