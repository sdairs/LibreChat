CREATE TABLE "chat_projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_count" integer DEFAULT 0 NOT NULL,
	"last_conversation_at" timestamp (3) with time zone,
	"last_conversation_id" uuid,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_projects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversation_tags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tag" text NOT NULL,
	"user_id" uuid NOT NULL,
	"description" text,
	"count" integer DEFAULT 0 NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversation_tags" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text DEFAULT 'New Chat' NOT NULL,
	"endpoint" text,
	"endpoint_type" text,
	"model" text,
	"agent_id" text,
	"assistant_id" text,
	"spec" text,
	"icon_url" text,
	"is_archived" boolean DEFAULT false NOT NULL,
	"is_temporary" boolean DEFAULT false NOT NULL,
	"pinned" boolean,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"chat_project_id" uuid,
	"files" uuid[],
	"expired_at" timestamp (3) with time zone,
	"settings" jsonb,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "favorites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"item_type" text NOT NULL,
	"item_id" text NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "favorites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "memories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"agent_id" text,
	"token_count" integer DEFAULT 0 NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memories_user_id_agent_id_key_tenant_id_key" UNIQUE NULLS NOT DISTINCT("user_id","agent_id","key","tenant_id")
);
--> statement-breakpoint
ALTER TABLE "memories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"parent_message_id" uuid,
	"model" text,
	"endpoint" text,
	"sender" text,
	"text" text,
	"summary" text,
	"search_text" text,
	"token_count" integer,
	"summary_token_count" integer,
	"is_created_by_user" boolean DEFAULT false NOT NULL,
	"is_temporary" boolean DEFAULT false NOT NULL,
	"unfinished" boolean DEFAULT false NOT NULL,
	"error" boolean DEFAULT false NOT NULL,
	"finish_reason" text,
	"feedback" jsonb,
	"files" jsonb,
	"content" jsonb,
	"attachments" jsonb,
	"metadata" jsonb,
	"context_meta" jsonb,
	"thread_id" text,
	"icon_url" text,
	"manual_skills" text[],
	"always_applied_skills" text[],
	"quotes" text[],
	"added_convo" boolean,
	"expired_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "presets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"preset_id" uuid NOT NULL,
	"user_id" uuid,
	"title" text DEFAULT 'New Chat' NOT NULL,
	"default_preset" boolean,
	"order" integer,
	"settings" jsonb,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "presets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "shared_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"title" text,
	"user_id" uuid,
	"share_id" text,
	"target_message_id" uuid,
	"message_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"snapshot_files" boolean,
	"file_snapshots" jsonb,
	"expired_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shared_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tool_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"tool_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"result" jsonb,
	"attachments" jsonb,
	"block_index" integer,
	"part_index" integer,
	"expired_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tool_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_projects" ADD CONSTRAINT "chat_projects_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_tags" ADD CONSTRAINT "conversation_tags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_chat_project_id_chat_projects_id_fk" FOREIGN KEY ("chat_project_id") REFERENCES "public"."chat_projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "favorites" ADD CONSTRAINT "favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presets" ADD CONSTRAINT "presets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_links" ADD CONSTRAINT "shared_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_projects_user_id_name_id_idx" ON "chat_projects" USING btree ("user_id","name","id");--> statement-breakpoint
CREATE INDEX "chat_projects_user_id_created_at_id_idx" ON "chat_projects" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "chat_projects_user_id_last_conversation_at_id_idx" ON "chat_projects" USING btree ("user_id","last_conversation_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_tags_tag_user_id_tenant_id_key" ON "conversation_tags" USING btree ("tag","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "conversation_tags_user_id_position_idx" ON "conversation_tags" USING btree ("user_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_conversation_id_user_id_tenant_id_key" ON "conversations" USING btree ("conversation_id","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "conversations_user_project_updated_id_idx" ON "conversations" USING btree ("user_id","chat_project_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_user_project_created_id_idx" ON "conversations" USING btree ("user_id","chat_project_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_user_id_is_temporary_expired_at_idx" ON "conversations" USING btree ("user_id","is_temporary","expired_at");--> statement-breakpoint
CREATE INDEX "conversations_tags_idx" ON "conversations" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "conversations_expired_at_idx" ON "conversations" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "favorites_user_id_item_type_item_id_key" ON "favorites" USING btree ("user_id","item_type","item_id");--> statement-breakpoint
CREATE INDEX "favorites_user_id_created_at_idx" ON "favorites" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_message_id_user_id_tenant_id_key" ON "messages" USING btree ("message_id","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "messages_conversation_id_user_id_created_at_idx" ON "messages" USING btree ("conversation_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "messages_created_at_idx" ON "messages" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "messages_user_id_updated_at_idx" ON "messages" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "messages_expired_at_idx" ON "messages" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "presets_preset_id_tenant_id_key" ON "presets" USING btree ("preset_id","tenant_id");--> statement-breakpoint
CREATE INDEX "presets_user_id_default_preset_idx" ON "presets" USING btree ("user_id","default_preset");--> statement-breakpoint
CREATE UNIQUE INDEX "shared_links_share_id_tenant_id_key" ON "shared_links" USING btree ("share_id","tenant_id") WHERE share_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "shared_links_conversation_user_target_tenant_idx" ON "shared_links" USING btree ("conversation_id","user_id","target_message_id","tenant_id");--> statement-breakpoint
CREATE INDEX "shared_links_user_id_idx" ON "shared_links" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "shared_links_updated_at_idx" ON "shared_links" USING btree ("updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "shared_links_user_id_created_at_idx" ON "shared_links" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "shared_links_expired_at_idx" ON "shared_links" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tool_calls_message_id_user_id_tenant_id_idx" ON "tool_calls" USING btree ("message_id","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "tool_calls_conversation_id_user_id_tenant_id_idx" ON "tool_calls" USING btree ("conversation_id","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "tool_calls_expired_at_idx" ON "tool_calls" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chat_projects" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversation_tags" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversations" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "favorites" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "memories" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "messages" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "presets" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shared_links" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tool_calls" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "conversations" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "messages" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "conversation_tags" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "chat_projects" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "presets" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "shared_links" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tool_calls" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "memories" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "favorites" TO librechat_app;