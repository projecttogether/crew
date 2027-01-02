-- The sign-in provider's tokens are no longer stored (auth/auth.ts); Crew never needed them after the sign-in.
UPDATE "accounts" SET "access_token" = NULL, "refresh_token" = NULL, "id_token" = NULL
WHERE "access_token" IS NOT NULL OR "refresh_token" IS NOT NULL OR "id_token" IS NOT NULL;
