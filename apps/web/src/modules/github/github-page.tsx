import { useId, type ReactNode } from "react";
import { Controller, useForm } from "react-hook-form";
import { ExternalLink, KeyRound, Plug, Save } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import {
  githubSettingsUpdateSchema,
  type GithubCheckResult,
  type GithubSettings,
  type GithubSettingsUpdate,
} from "@crew/shared/api/github";
import { CheckResultAlert } from "@/components/check-result";
import { Page, PageHeader } from "@/components/ui/page";
import { initialSecret, type SecretValue } from "@/components/ui/secret-field";
import { ErrorState, LoadingState } from "@/components/ui/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useLocale, useT } from "@/i18n";
import { errorMessage } from "@/lib/api";
import { applyServerErrors, firstMessage, useSchemaResolver } from "@/lib/validation";
import { useCheckGithub, useGithubSettings, useUpdateGithub } from "./api";
import { messages } from "./messages";

const NEW_APP_URL = "https://github.com/settings/apps/new";

function Step(props: { title: string; description: ReactNode; children?: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{props.title}</h2>
        </CardTitle>
        <CardDescription>{props.description}</CardDescription>
      </CardHeader>
      {props.children ? <CardContent className="grid gap-4">{props.children}</CardContent> : null}
    </Card>
  );
}

function StatusCard({ settings }: { settings: GithubSettings }) {
  const t = useT(messages);
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("status")}</h2>
        </CardTitle>
        {!settings.appId || !settings.hasPrivateKey ? (
          <CardDescription>{t("notConnected")}</CardDescription>
        ) : null}
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">{t("appId")}</dt>
          <dd className="font-mono">{settings.appId ?? "—"}</dd>
          <dt className="text-muted-foreground">{t("privateKey")}</dt>
          <dd>
            {settings.hasPrivateKey ? (
              <Badge variant="secondary" className="max-w-full truncate font-mono">
                {settings.privateKeyFingerprint ?? "…"}
              </Badge>
            ) : (
              <span className="text-muted-foreground">{t("missing")}</span>
            )}
          </dd>
        </dl>
      </CardContent>
    </Card>
  );
}

type AppValues = { appId: string; privateKey: SecretValue };

const appSchema = z
  .object({ appId: z.string(), privateKey: z.object({ mode: z.string(), value: z.string() }) })
  .transform((values): unknown => ({
    appId: values.appId.trim() || undefined,
    privateKey:
      values.privateKey.mode === "replace" && values.privateKey.value.trim()
        ? values.privateKey.value.trim()
        : undefined,
  }))
  .pipe(githubSettingsUpdateSchema);

/** A write-only key file: keep the stored one or paste a new one. */
function PrivateKeyField(props: {
  id: string;
  settings: GithubSettings;
  value: SecretValue;
  onChange: (value: SecretValue) => void;
  error?: string;
}) {
  const t = useT(messages);
  const { value, onChange } = props;
  return (
    <Field data-invalid={props.error ? true : undefined}>
      <FieldLabel htmlFor={props.id}>{t("privateKey")}</FieldLabel>
      {props.settings.hasPrivateKey && value.mode === "keep" ? (
        <div className="flex flex-wrap items-center gap-2" id={props.id} tabIndex={-1}>
          <Badge variant="secondary" className="max-w-full truncate">
            <KeyRound />
            {t("stored", { hint: props.settings.privateKeyFingerprint ?? "…" })}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onChange({ mode: "replace", value: "" })}
          >
            {t("replace")}
          </Button>
        </div>
      ) : (
        <div className="grid gap-2">
          <Textarea
            id={props.id}
            rows={6}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={t("privateKeyPlaceholder")}
            value={value.value}
            aria-invalid={props.error ? true : undefined}
            aria-describedby={`${props.id}-hint`}
            autoFocus={props.settings.hasPrivateKey}
            onChange={(event) => onChange({ mode: "replace", value: event.target.value })}
          />
          {props.settings.hasPrivateKey ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-fit"
              onClick={() => onChange({ mode: "keep", value: "" })}
            >
              {t("keep")}
            </Button>
          ) : null}
        </div>
      )}
      <FieldDescription id={`${props.id}-hint`}>{t("privateKeyHint")}</FieldDescription>
      {props.error ? <FieldError>{props.error}</FieldError> : null}
    </Field>
  );
}

function CheckDetails({ result }: { result: GithubCheckResult }) {
  const t = useT(messages);
  return (
    <CheckResultAlert result={result}>
      {result.appName ? <p>{t("checkApp", { name: result.appName })}</p> : null}
      {result.repositories.length ? (
        <div className="grid gap-1">
          <p className="font-medium">{t("checkRepositories")}</p>
          <ul className="font-mono text-xs">
            {result.repositories.map((repository) => (
              <li key={repository}>{repository}</li>
            ))}
          </ul>
          {result.truncated ? <p>{t("checkTruncated")}</p> : null}
        </div>
      ) : null}
    </CheckResultAlert>
  );
}

function AppStep({ settings }: { settings: GithubSettings }) {
  const t = useT(messages);
  const locale = useLocale();
  const id = useId();
  const update = useUpdateGithub();
  const check = useCheckGithub();
  const resolver = useSchemaResolver<AppValues, GithubSettingsUpdate>(appSchema);
  const initial = (saved: GithubSettings): AppValues => ({
    appId: saved.appId ?? "",
    privateKey: initialSecret(saved.hasPrivateKey),
  });
  const form = useForm<AppValues, unknown, GithubSettingsUpdate>({
    resolver,
    defaultValues: initial(settings),
  });
  const { isSubmitting, errors } = form.formState;

  const save = form.handleSubmit(async (input) => {
    try {
      const saved = await update.mutateAsync(input);
      form.reset(initial(saved));
      check.reset();
      toast.success(t("saved"));
    } catch (error) {
      applyServerErrors(form, error, locale);
      toast.error(errorMessage(error));
    }
  });

  const runCheck = async () => {
    try {
      await check.mutateAsync();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <Step title={t("step4")} description={t("step4Text")}>
      <form className="grid gap-6" onSubmit={(event) => void save(event)} noValidate>
        <FieldGroup className="gap-6">
          <Field data-invalid={errors.appId ? true : undefined}>
            <FieldLabel htmlFor={`${id}-app-id`}>{t("appId")}</FieldLabel>
            <Input
              id={`${id}-app-id`}
              inputMode="numeric"
              autoComplete="off"
              maxLength={12}
              placeholder="123456"
              className="font-mono sm:max-w-48"
              aria-invalid={errors.appId ? true : undefined}
              {...form.register("appId")}
            />
            <FieldError errors={[errors.appId]} />
          </Field>
          <Controller
            control={form.control}
            name="privateKey"
            render={({ field, fieldState }) => (
              <PrivateKeyField
                id={`${id}-key`}
                settings={settings}
                value={field.value}
                onChange={field.onChange}
                error={firstMessage(fieldState.error)}
              />
            )}
          />
        </FieldGroup>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={isSubmitting || !form.formState.isDirty}>
            {isSubmitting ? <Spinner /> : <Save />}
            {t("save")}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={check.isPending || !settings.appId || !settings.hasPrivateKey}
            onClick={() => void runCheck()}
          >
            {check.isPending ? <Spinner /> : <Plug />}
            {check.isPending ? t("checking") : t("check")}
          </Button>
        </div>
      </form>
      {check.data ? <CheckDetails result={check.data} /> : null}
    </Step>
  );
}

export function GithubPage() {
  const t = useT(messages);
  const settings = useGithubSettings();
  return (
    <Page className="max-w-4xl">
      <PageHeader title={t("title")} description={t("description")} />
      {settings.isLoading ? (
        <LoadingState />
      ) : settings.isError || !settings.data ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <>
          <StatusCard settings={settings.data} />
          <Step title={t("step1")} description={t("step1Text")}>
            <p className="text-muted-foreground text-sm">{t("step1Permissions")}</p>
            <Button asChild variant="outline" className="w-fit">
              <a href={NEW_APP_URL} target="_blank" rel="noreferrer noopener">
                <ExternalLink />
                {t("openGithub")}
              </a>
            </Button>
          </Step>
          <Step title={t("step2")} description={t("step2Text")} />
          <Step title={t("step3")} description={t("step3Text")} />
          <AppStep settings={settings.data} />
        </>
      )}
    </Page>
  );
}
