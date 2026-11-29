CREATE TABLE "campaign_invitations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"campaign_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"invited_by_user_id" uuid NOT NULL,
	"email_normalized" varchar(320),
	"role" varchar(24) NOT NULL,
	"token_hash" char(64) NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_invitations_role_check" CHECK ("campaign_invitations"."role" in ('owner', 'editor', 'viewer')),
	CONSTRAINT "campaign_invitations_uses_check" CHECK ("campaign_invitations"."max_uses" >= 1 and "campaign_invitations"."use_count" >= 0 and "campaign_invitations"."use_count" <= "campaign_invitations"."max_uses")
);
--> statement-breakpoint
CREATE TABLE "campaign_memberships" (
	"id" uuid PRIMARY KEY NOT NULL,
	"campaign_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" varchar(24) NOT NULL,
	"status" varchar(24) DEFAULT 'active' NOT NULL,
	"invited_by_user_id" uuid,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_memberships_role_check" CHECK ("campaign_memberships"."role" in ('owner', 'editor', 'viewer')),
	CONSTRAINT "campaign_memberships_status_check" CHECK ("campaign_memberships"."status" in ('active', 'removed'))
);
--> statement-breakpoint
ALTER TABLE "campaign_invitations" ADD CONSTRAINT "campaign_invitations_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_invitations" ADD CONSTRAINT "campaign_invitations_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "public"."campaigns"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_memberships" ADD CONSTRAINT "campaign_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_memberships" ADD CONSTRAINT "campaign_memberships_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_memberships" ADD CONSTRAINT "campaign_memberships_campaign_fk" FOREIGN KEY ("workspace_id","campaign_id") REFERENCES "public"."campaigns"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_invitations_token_hash_unique" ON "campaign_invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "campaign_invitations_campaign_active_idx" ON "campaign_invitations" USING btree ("campaign_id","expires_at") WHERE "campaign_invitations"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_memberships_campaign_user_unique" ON "campaign_memberships" USING btree ("campaign_id","user_id");--> statement-breakpoint
CREATE INDEX "campaign_memberships_user_status_idx" ON "campaign_memberships" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "campaign_memberships_campaign_status_idx" ON "campaign_memberships" USING btree ("campaign_id","status");