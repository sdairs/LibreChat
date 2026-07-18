CREATE TABLE "balances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"token_credits" double precision DEFAULT 0 NOT NULL,
	"auto_refill_enabled" boolean DEFAULT false NOT NULL,
	"refill_interval_value" integer DEFAULT 30 NOT NULL,
	"refill_interval_unit" text DEFAULT 'days' NOT NULL,
	"last_refill" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"refill_amount" double precision DEFAULT 0 NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "balances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "express_sessions" (
	"sid" text PRIMARY KEY NOT NULL,
	"sess" jsonb NOT NULL,
	"expire" timestamp (3) with time zone NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "express_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp (3) with time zone,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"refresh_token_hash" text NOT NULL,
	"expiration" timestamp (3) with time zone NOT NULL,
	"user_id" uuid NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"email" text,
	"type" text,
	"identifier" text,
	"token" text NOT NULL,
	"metadata" jsonb,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text,
	"username" text DEFAULT '' NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"password" text,
	"avatar" text,
	"provider" text DEFAULT 'local' NOT NULL,
	"role" text DEFAULT 'USER' NOT NULL,
	"google_id" text,
	"facebook_id" text,
	"openid_id" text,
	"openid_issuer" text,
	"saml_id" text,
	"ldap_id" text,
	"github_id" text,
	"discord_id" text,
	"apple_id" text,
	"plugins" jsonb,
	"two_factor_enabled" boolean DEFAULT false NOT NULL,
	"totp_secret" text,
	"backup_codes" jsonb,
	"pending_totp_secret" text,
	"pending_backup_codes" jsonb,
	"refresh_token" jsonb,
	"expires_at" timestamp (3) with time zone,
	"terms_accepted" boolean DEFAULT false NOT NULL,
	"terms_accepted_at" timestamp (3) with time zone,
	"personalization" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"favorites" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"skill_states" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"id_on_the_source" text,
	"tenant_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "balances" ADD CONSTRAINT "balances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keys" ADD CONSTRAINT "keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "balances_user_id_tenant_id_key" ON "balances" USING btree ("user_id","tenant_id");--> statement-breakpoint
CREATE INDEX "express_sessions_expire_idx" ON "express_sessions" USING btree ("expire");--> statement-breakpoint
CREATE UNIQUE INDEX "keys_user_id_name_tenant_id_key" ON "keys" USING btree ("user_id","name","tenant_id");--> statement-breakpoint
CREATE INDEX "keys_expires_at_idx" ON "keys" USING btree ("expires_at") WHERE expires_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_refresh_token_hash_idx" ON "sessions" USING btree ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "sessions_expiration_idx" ON "sessions" USING btree ("expiration");--> statement-breakpoint
CREATE INDEX "tokens_user_id_type_identifier_idx" ON "tokens" USING btree ("user_id","type","identifier");--> statement-breakpoint
CREATE INDEX "tokens_identifier_idx" ON "tokens" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "tokens_email_idx" ON "tokens" USING btree ("email");--> statement-breakpoint
CREATE INDEX "tokens_expires_at_idx" ON "tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_tenant_id_key" ON "users" USING btree ("email","tenant_id");--> statement-breakpoint
CREATE INDEX "users_role_tenant_id_idx" ON "users" USING btree ("role","tenant_id");--> statement-breakpoint
CREATE INDEX "users_id_on_the_source_openid_issuer_tenant_id_idx" ON "users" USING btree ("id_on_the_source","openid_issuer","tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_google_id_tenant_id_key" ON "users" USING btree ("google_id","tenant_id") WHERE google_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_facebook_id_tenant_id_key" ON "users" USING btree ("facebook_id","tenant_id") WHERE facebook_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_saml_id_tenant_id_key" ON "users" USING btree ("saml_id","tenant_id") WHERE saml_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_ldap_id_tenant_id_key" ON "users" USING btree ("ldap_id","tenant_id") WHERE ldap_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_github_id_tenant_id_key" ON "users" USING btree ("github_id","tenant_id") WHERE github_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_discord_id_tenant_id_key" ON "users" USING btree ("discord_id","tenant_id") WHERE discord_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_apple_id_tenant_id_key" ON "users" USING btree ("apple_id","tenant_id") WHERE apple_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_openid_id_openid_issuer_tenant_id_key" ON "users" USING btree ("openid_id","openid_issuer","tenant_id") WHERE openid_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "users_expires_at_idx" ON "users" USING btree ("expires_at") WHERE expires_at IS NOT NULL;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "balances" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "express_sessions" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "keys" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sessions" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tokens" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "users" AS PERMISSIVE FOR ALL TO "librechat_app" USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "users" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "sessions" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "tokens" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "keys" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "balances" TO librechat_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "express_sessions" TO librechat_app;