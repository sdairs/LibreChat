CREATE TABLE "actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"action_id" text NOT NULL,
	"type" text DEFAULT 'action_prototype' NOT NULL,
	"settings" jsonb,
	"agent_id" text,
	"assistant_id" text,
	"metadata" jsonb NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_api_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_hash" text NOT NULL,
	"key_prefix" text NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"expires_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_api_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_categories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"label" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"custom" boolean DEFAULT false NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_categories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"name" text,
	"description" text,
	"instructions" text,
	"avatar" jsonb,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"model_parameters" jsonb,
	"artifacts" text,
	"access_level" integer,
	"recursion_limit" integer,
	"tools" text[],
	"skills" text[],
	"skills_enabled" boolean,
	"tool_kwargs" jsonb,
	"actions" text[],
	"author" uuid NOT NULL,
	"author_name" text,
	"hide_sequential_outputs" boolean,
	"end_after_tools" boolean,
	"stateful_code_sessions" boolean,
	"agent_ids" text[],
	"edges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"conversation_starters" text[] DEFAULT '{}'::text[] NOT NULL,
	"tool_resources" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"versions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"category" text DEFAULT 'general' NOT NULL,
	"support_contact" jsonb,
	"is_promoted" boolean DEFAULT false NOT NULL,
	"mcp_server_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"tool_options" jsonb,
	"subagents" jsonb,
	"memory_scope" text,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assistants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"assistant_id" text NOT NULL,
	"avatar" jsonb,
	"conversation_starters" text[] DEFAULT '{}'::text[] NOT NULL,
	"access_level" integer,
	"file_ids" text[],
	"actions" text[],
	"append_current_datetime" boolean DEFAULT false NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid,
	"message_id" uuid,
	"file_id" uuid NOT NULL,
	"temp_file_id" text,
	"bytes" bigint NOT NULL,
	"filename" text NOT NULL,
	"filepath" text NOT NULL,
	"storage_key" text,
	"storage_region" text,
	"object" text DEFAULT 'file' NOT NULL,
	"embedded" boolean,
	"type" text NOT NULL,
	"text" text,
	"text_format" text,
	"status" text,
	"preview_error" text,
	"preview_revision" text,
	"context" text,
	"usage" integer DEFAULT 0 NOT NULL,
	"source" text DEFAULT 'local' NOT NULL,
	"model" text,
	"width" integer,
	"height" integer,
	"metadata" jsonb,
	"expires_at" timestamp (3) with time zone,
	"expired_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_name" text NOT NULL,
	"config" jsonb NOT NULL,
	"author" uuid,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_servers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "prompt_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"number_of_generations" integer DEFAULT 0 NOT NULL,
	"oneliner" text DEFAULT '' NOT NULL,
	"category" text DEFAULT '' NOT NULL,
	"production_id" uuid,
	"author" uuid NOT NULL,
	"author_name" text NOT NULL,
	"command" text,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "prompt_groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "prompts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"group_id" uuid NOT NULL,
	"author" uuid NOT NULL,
	"prompt" text NOT NULL,
	"type" text NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "prompts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "skill_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"skill_id" uuid NOT NULL,
	"relative_path" text NOT NULL,
	"file_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"filepath" text NOT NULL,
	"storage_key" text,
	"storage_region" text,
	"source" text NOT NULL,
	"source_metadata" jsonb,
	"mime_type" text NOT NULL,
	"bytes" bigint NOT NULL,
	"category" text DEFAULT 'other' NOT NULL,
	"is_executable" boolean DEFAULT false NOT NULL,
	"author" uuid NOT NULL,
	"content" text,
	"is_binary" boolean,
	"code_env_ref" jsonb,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skill_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "skill_sync_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"credential_key" text NOT NULL,
	"encrypted_token" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skill_sync_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "skill_sync_statuses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"source_id" text NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"credential_key" text,
	"owner" text,
	"repo" text,
	"ref" text,
	"paths" text[],
	"started_at" timestamp (3) with time zone,
	"finished_at" timestamp (3) with time zone,
	"last_success_at" timestamp (3) with time zone,
	"last_failure_at" timestamp (3) with time zone,
	"error_code" text,
	"error_message" text,
	"synced_skill_count" integer DEFAULT 0 NOT NULL,
	"synced_file_count" integer DEFAULT 0 NOT NULL,
	"deleted_skill_count" integer DEFAULT 0 NOT NULL,
	"deleted_file_count" integer DEFAULT 0 NOT NULL,
	"lock_owner" text,
	"lock_expires_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skill_sync_statuses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "skills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"display_title" text,
	"description" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"frontmatter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"disable_model_invocation" boolean DEFAULT false NOT NULL,
	"user_invocable" boolean DEFAULT true NOT NULL,
	"allowed_tools" text[],
	"category" text DEFAULT '' NOT NULL,
	"author" uuid NOT NULL,
	"author_name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'inline' NOT NULL,
	"source_metadata" jsonb,
	"file_count" integer DEFAULT 0 NOT NULL,
	"always_apply" boolean DEFAULT false NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skills" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistants" ADD CONSTRAINT "assistants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_groups" ADD CONSTRAINT "prompt_groups_production_id_prompts_id_fk" FOREIGN KEY ("production_id") REFERENCES "public"."prompts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_groups" ADD CONSTRAINT "prompt_groups_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompts" ADD CONSTRAINT "prompts_group_id_prompt_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."prompt_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompts" ADD CONSTRAINT "prompts_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_files" ADD CONSTRAINT "skill_files_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_files" ADD CONSTRAINT "skill_files_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_sync_credentials" ADD CONSTRAINT "skill_sync_credentials_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_sync_credentials" ADD CONSTRAINT "skill_sync_credentials_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_author_users_id_fk" FOREIGN KEY ("author") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "actions_action_id_user_id_tenant_id_key" ON "actions" USING btree ("action_id","user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "actions_user_id_idx" ON "actions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_api_keys_user_id_idx" ON "agent_api_keys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_api_keys_key_hash_idx" ON "agent_api_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "agent_api_keys_key_prefix_idx" ON "agent_api_keys" USING btree ("key_prefix");--> statement-breakpoint
CREATE INDEX "agent_api_keys_user_id_name_tenant_id_idx" ON "agent_api_keys" USING btree ("user_id","name","tenant_id");--> statement-breakpoint
CREATE INDEX "agent_api_keys_expires_at_idx" ON "agent_api_keys" USING btree ("expires_at") WHERE expires_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_categories_value_tenant_id_key" ON "agent_categories" USING btree ("value","tenant_id");--> statement-breakpoint
CREATE INDEX "agent_categories_is_active_order_idx" ON "agent_categories" USING btree ("is_active","order");--> statement-breakpoint
CREATE INDEX "agent_categories_order_label_idx" ON "agent_categories" USING btree ("order","label");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_agent_id_tenant_id_key" ON "agents" USING btree ("agent_id","tenant_id");--> statement-breakpoint
CREATE INDEX "agents_updated_at_id_idx" ON "agents" USING btree ("updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "agents_category_idx" ON "agents" USING btree ("category");--> statement-breakpoint
CREATE INDEX "agents_is_promoted_idx" ON "agents" USING btree ("is_promoted") WHERE is_promoted;--> statement-breakpoint
CREATE INDEX "agents_mcp_server_names_idx" ON "agents" USING gin ("mcp_server_names");--> statement-breakpoint
CREATE INDEX "agents_edges_idx" ON "agents" USING gin ("edges" jsonb_path_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "assistants_assistant_id_user_id_tenant_id_key" ON "assistants" USING btree ("assistant_id","user_id","tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "files_file_id_tenant_id_key" ON "files" USING btree ("file_id","tenant_id");--> statement-breakpoint
CREATE INDEX "files_user_id_idx" ON "files" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "files_conversation_id_idx" ON "files" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "files_message_id_idx" ON "files" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "files_status_idx" ON "files" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "files_filename_conversation_context_tenant_id_key" ON "files" USING btree ("filename","conversation_id","context","tenant_id") WHERE context = 'execute_code';--> statement-breakpoint
CREATE INDEX "files_expired_at_idx" ON "files" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "files_expires_at_idx" ON "files" USING btree ("expires_at") WHERE expires_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_servers_server_name_tenant_id_key" ON "mcp_servers" USING btree ("server_name","tenant_id");--> statement-breakpoint
CREATE INDEX "mcp_servers_updated_at_id_idx" ON "mcp_servers" USING btree ("updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "mcp_servers_author_idx" ON "mcp_servers" USING btree ("author");--> statement-breakpoint
CREATE INDEX "prompt_groups_name_idx" ON "prompt_groups" USING btree ("name");--> statement-breakpoint
CREATE INDEX "prompt_groups_category_idx" ON "prompt_groups" USING btree ("category");--> statement-breakpoint
CREATE INDEX "prompt_groups_author_idx" ON "prompt_groups" USING btree ("author");--> statement-breakpoint
CREATE INDEX "prompt_groups_command_idx" ON "prompt_groups" USING btree ("command");--> statement-breakpoint
CREATE INDEX "prompt_groups_generations_updated_id_idx" ON "prompt_groups" USING btree ("number_of_generations" DESC NULLS LAST,"updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "prompts_group_id_created_at_idx" ON "prompts" USING btree ("group_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prompts_author_idx" ON "prompts" USING btree ("author");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_files_skill_id_relative_path_key" ON "skill_files" USING btree ("skill_id","relative_path");--> statement-breakpoint
CREATE INDEX "skill_files_skill_id_category_idx" ON "skill_files" USING btree ("skill_id","category");--> statement-breakpoint
CREATE INDEX "skill_files_file_id_idx" ON "skill_files" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_sync_credentials_provider_credential_key_key" ON "skill_sync_credentials" USING btree ("provider","credential_key");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_sync_statuses_provider_source_id_tenant_id_key" ON "skill_sync_statuses" USING btree ("provider","source_id","tenant_id");--> statement-breakpoint
CREATE INDEX "skill_sync_statuses_lock_expires_at_idx" ON "skill_sync_statuses" USING btree ("lock_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "skills_name_author_tenant_id_key" ON "skills" USING btree ("name","author","tenant_id");--> statement-breakpoint
CREATE INDEX "skills_author_tenant_id_idx" ON "skills" USING btree ("author","tenant_id");--> statement-breakpoint
CREATE INDEX "skills_category_updated_at_idx" ON "skills" USING btree ("category","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "skills_updated_at_id_idx" ON "skills" USING btree ("updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "skills_always_apply_tenant_id_idx" ON "skills" USING btree ("always_apply","tenant_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "actions" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_api_keys" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_categories" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agents" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "assistants" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "files" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_servers" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "prompt_groups" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "prompts" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "skill_files" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "skill_sync_credentials" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "skill_sync_statuses" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "skills" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE INDEX "skills_source_upstream_id_tenant_id_idx" ON "skills" USING btree ("source",(source_metadata->>'upstreamId'),"tenant_id");--> statement-breakpoint
CREATE INDEX "skills_source_source_id_tenant_id_idx" ON "skills" USING btree ("source",(source_metadata->>'sourceId'),"tenant_id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "files" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "agents" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "agent_api_keys" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "agent_categories" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "mcp_servers" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "actions" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "assistants" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "prompts" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "prompt_groups" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "skills" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "skill_files" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "skill_sync_credentials" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "skill_sync_statuses" TO librechat_app;