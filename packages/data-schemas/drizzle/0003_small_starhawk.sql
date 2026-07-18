CREATE TABLE "access_roles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"access_role_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"resource_type" text DEFAULT 'agent' NOT NULL,
	"perm_bits" integer NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_roles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "acl_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text,
	"principal_model" text,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"perm_bits" integer DEFAULT 1 NOT NULL,
	"role_id" uuid,
	"inherited_from" uuid,
	"granted_by" uuid,
	"granted_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expired_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "acl_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "configs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"principal_model" text NOT NULL,
	"priority" integer NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tombstones" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"config_version" integer DEFAULT 0 NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "configs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"email" text,
	"avatar" text,
	"member_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"source" text DEFAULT 'local' NOT NULL,
	"id_on_the_source" text,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"permissions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "system_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"capability" text NOT NULL,
	"granted_by" uuid,
	"granted_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "system_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "acl_entries" ADD CONSTRAINT "acl_entries_role_id_access_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."access_roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_entries" ADD CONSTRAINT "acl_entries_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_grants" ADD CONSTRAINT "system_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "access_roles_access_role_id_tenant_id_key" ON "access_roles" USING btree ("access_role_id","tenant_id");--> statement-breakpoint
CREATE INDEX "access_roles_resource_type_perm_bits_idx" ON "access_roles" USING btree ("resource_type","perm_bits" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "acl_entries_principal_resource_idx" ON "acl_entries" USING btree ("principal_id","principal_type","resource_type","resource_id","tenant_id");--> statement-breakpoint
CREATE INDEX "acl_entries_resource_principal_idx" ON "acl_entries" USING btree ("resource_id","principal_type","principal_id","tenant_id");--> statement-breakpoint
CREATE INDEX "acl_entries_principal_perm_idx" ON "acl_entries" USING btree ("principal_id","perm_bits","resource_type","tenant_id");--> statement-breakpoint
CREATE INDEX "acl_entries_type_perm_resource_idx" ON "acl_entries" USING btree ("principal_type","resource_type","perm_bits","resource_id");--> statement-breakpoint
CREATE INDEX "acl_entries_expired_at_idx" ON "acl_entries" USING btree ("expired_at") WHERE expired_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "acl_entries_inherited_from_idx" ON "acl_entries" USING btree ("inherited_from") WHERE inherited_from IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "configs_principal_type_principal_id_tenant_id_key" ON "configs" USING btree ("principal_type","principal_id","tenant_id");--> statement-breakpoint
CREATE INDEX "configs_principal_type_principal_id_is_active_tenant_id_idx" ON "configs" USING btree ("principal_type","principal_id","is_active","tenant_id");--> statement-breakpoint
CREATE INDEX "configs_priority_is_active_tenant_id_idx" ON "configs" USING btree ("priority","is_active","tenant_id");--> statement-breakpoint
CREATE INDEX "groups_name_idx" ON "groups" USING btree ("name");--> statement-breakpoint
CREATE INDEX "groups_email_idx" ON "groups" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "groups_id_on_the_source_source_tenant_id_key" ON "groups" USING btree ("id_on_the_source","source","tenant_id") WHERE id_on_the_source IS NOT NULL;--> statement-breakpoint
CREATE INDEX "groups_member_ids_idx" ON "groups" USING gin ("member_ids");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_name_tenant_id_key" ON "roles" USING btree ("name","tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "system_grants_principal_capability_tenant_id_key" ON "system_grants" USING btree ("principal_type","principal_id","capability","tenant_id");--> statement-breakpoint
CREATE INDEX "system_grants_capability_tenant_id_idx" ON "system_grants" USING btree ("capability","tenant_id");--> statement-breakpoint
CREATE INDEX "system_grants_principal_type_capability_tenant_id_idx" ON "system_grants" USING btree ("principal_type","capability","tenant_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "access_roles" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "acl_entries" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "configs" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "groups" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "roles" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "system_grants" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "roles" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "access_roles" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "acl_entries" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "system_grants" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "groups" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "configs" TO librechat_app;