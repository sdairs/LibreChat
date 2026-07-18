CREATE TABLE "banners" (
	"id" uuid PRIMARY KEY NOT NULL,
	"banner_id" text NOT NULL,
	"message" text NOT NULL,
	"display_from" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"display_to" timestamp (3) with time zone,
	"type" text DEFAULT 'banner' NOT NULL,
	"is_public" boolean DEFAULT false NOT NULL,
	"persistable" boolean DEFAULT false NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "banners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "categories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"value" text NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "categories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "plugin_auths" (
	"id" uuid PRIMARY KEY NOT NULL,
	"auth_field" text NOT NULL,
	"value" text NOT NULL,
	"user_id" uuid NOT NULL,
	"plugin_key" text,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plugin_auths" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid,
	"token_type" text NOT NULL,
	"model" text,
	"context" text,
	"value_key" text,
	"rate" double precision,
	"raw_amount" double precision,
	"token_value" double precision,
	"rate_detail" jsonb,
	"input_tokens" integer,
	"write_tokens" integer,
	"read_tokens" integer,
	"message_id" uuid,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transactions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "plugin_auths" ADD CONSTRAINT "plugin_auths_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "banners_display_from_display_to_idx" ON "banners" USING btree ("display_from","display_to");--> statement-breakpoint
CREATE UNIQUE INDEX "categories_label_tenant_id_key" ON "categories" USING btree ("label","tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "categories_value_tenant_id_key" ON "categories" USING btree ("value","tenant_id");--> statement-breakpoint
CREATE INDEX "plugin_auths_user_id_auth_field_idx" ON "plugin_auths" USING btree ("user_id","auth_field");--> statement-breakpoint
CREATE INDEX "plugin_auths_user_id_plugin_key_idx" ON "plugin_auths" USING btree ("user_id","plugin_key");--> statement-breakpoint
CREATE INDEX "transactions_user_id_created_at_idx" ON "transactions" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "transactions_conversation_id_idx" ON "transactions" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "transactions_model_idx" ON "transactions" USING btree ("model");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "banners" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "categories" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "plugin_auths" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "transactions" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "banners" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "categories" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "plugin_auths" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "transactions" TO librechat_app;