ALTER TABLE "workspace_memberships" ADD COLUMN IF NOT EXISTS "role" varchar(24) DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "kind" varchar(24) DEFAULT 'shared' NOT NULL;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "workspace_memberships" ADD CONSTRAINT "workspace_memberships_role_check" CHECK ("workspace_memberships"."role" in ('owner', 'admin', 'editor', 'viewer'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_kind_check" CHECK ("workspaces"."kind" in ('personal', 'shared'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;