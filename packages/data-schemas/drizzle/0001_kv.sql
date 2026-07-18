CREATE TABLE "kv" (
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kv_namespace_key_pk" PRIMARY KEY("namespace","key")
);
--> statement-breakpoint
ALTER TABLE "kv" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "kv_expires_at_idx" ON "kv" USING btree ("expires_at") WHERE expires_at IS NOT NULL;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "kv" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "kv" TO librechat_app;
